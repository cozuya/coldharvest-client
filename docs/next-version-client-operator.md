# Parallel native dogfood operator handoff

This prepares the go-v1.4 dual-provider run in client #15
and [server #23](https://github.com/cozuya/coldharvest/issues/23). Installation, native upgrades,
owner database changes, activation and inference require separate owner authorization.
Preparation and deterministic qualification do not establish live provider success.
Use trusted absolute directories in `PATH`, without `.` or empty entries: the native harness
itself runs outside its command sandbox and starts from the solve's writable scratch directory.
Use the owner-approved qualification receipt for the exact source, artifact and CI, together
with server #24's acceptance receipt. [Current client status](client-status.md) links the
historical C09 receipt and current hardening work. C09 passed for its recorded source/package;
client #22 changes require a new full qualification receipt before using this procedure.

## Preserve state and install the qualified artifact

Record the resolved `coldharvest` and optional `ch` commands, installed package and content
manifest. Stop only the owner's active client workflow before replacing its installation.
Preserve configuration, journals, private evidence, scratch directories, pending transfers and
public research workspaces. Their XDG paths are documented in [local development](local-research-development.md).
Never delete an unknown dispatch, lock or failed research to obtain a clean start.

The owner's paused **invocation 10 is retained evidence and must never be resumed**.
It remains readable after upgrade. go-v1.4 negotiation rejects its go-v1.3 plan; an older
client is not permission to redispatch it.

The selected owner-approved qualification receipt supplies the exact clean source checkout `CH_CLIENT_SOURCE`, retained absolute
`CH_PACK_RECEIPT` (`packed.json`) and its `CH_PACK_RECEIPT_SHA`. The manifest binds the tarball
hash and every installed file; the tarball is the actual artifact exercised by installed coupled
tests. Keep both at their recorded paths. If relocated, independently verify a new receipt and
record its hash. After explicit installation approval:

```sh
cd "$CH_CLIENT_SOURCE"
git rev-parse HEAD
git rev-parse 'HEAD^{tree}'
node scripts/install-qualified.mts --receipt "$CH_PACK_RECEIPT" \
  --receipt-sha256 "$CH_PACK_RECEIPT_SHA"
coldharvest --version
```

Compare source identities to that same qualification receipt before running the installer. It verifies and installs
the retained artifact without rebuilding, refuses a foreign canonical command, and preserves a
foreign `ch`. Use `coldharvest` when the optional shortcut is unavailable. Development builds share
a version; `--version` alone cannot establish artifact identity. The separately published offline
inspector cannot run research. A disposable installation rehearsal adds `--prefix "$CH_DISPOSABLE_PREFIX"`.

## Server preparation and every-role readiness

Follow the immutable [server S06 backup, migration, staging and activation procedure](https://github.com/cozuya/coldharvest/blob/0ba4d75d5ad6042e0e0ce9769729d32fb2a1a4c4/docs/next-version-operator.md)
and its [acceptance receipt](https://github.com/cozuya/coldharvest/issues/24#issuecomment-6531735721).
Its merge, backup and client qualification gates apply before owner database changes. Migration
0007 preserves historical rows; never resume invocation 10, downgrade validators, or run old
server code against the upgraded databases. Server source and the immutable S01 contract-export
source are distinct identities. The consumed contract SHA-256 is
`fbc87e6edec5e7b982312c75aa0bd8a43a93b23801c8a5f067b01c7f52441e7d`.

Stage the checked v3 model policy with both native routes and solve computation enabled, plus
the actual approved frontier base and prompt references, following S06. API routes are disabled
for this dogfood. Use the server's `--check` and staging receipts as the policy authority; the
client helper below does not validate publication or replace the server's schema.

Before activation/inference, create an owned 0600 `readiness-policies.json` under an owned 0700
directory. Populate these fields from the actual staged files and receipt, never test fixture IDs:

```json
{
  "modelsFile": "/absolute/private/policies/models-v3.json",
  "baseModelsFile": "/absolute/private/policies/frontier-v1.json",
  "modelPolicy": { "id": "ACTUAL-STAGED-V3-UUID", "sha256": "ACTUAL-V3-SHA256" }
}
```

Use the same clean source and its frozen dependencies, with the intended native executables on
PATH. Choose a new state directory under an existing owned 0700 parent:

```sh
cd "$CH_CLIENT_SOURCE"
pnpm install --frozen-lockfile
node scripts/next-readiness.mts --policies "$CH_READINESS_POLICIES" \
  --state "$CH_NEW_READINESS_DIR"
```

This source-only helper verifies exact v3/base file hashes, then checks scout, novelty, preparation,
solve and critique controls for each enabled provider/access route. It reads no prompt text and
creates no workflow, model thread, turn, quota probe or inference request. Local diagnostic profiles
use marker prompt references solely for the shared contract validator; they are never server tasks.
For native routes it checks installed version provenance, authentication and capabilities, including
solve sandbox readiness. Codex checks the requested model/effort catalog. Claude's model availability
remains unverified until execution; its init echo and runtime checks still apply. Enabled API routes
receive configuration validation only, with no key, authentication, funding or model-availability
probe. The receipt labels this distinction and lists disabled routes explicitly.

Keep `readiness.json`, or the partial `readiness-failed.json` if a role fails. A failure reports the
role, missing capability and observed harness version where available. Fix the named capability
through an authorized operator change and use a new readiness directory. Do not substitute another
model or infer live success from metadata. The actual invocation repeats checks against its pinned
plan. Native computation currently requires Linux/WSL2; macOS computation is not qualified.

There is no harness version gate. The owner-accepted C04-K2 gap remains: Claude Code 2.1.284's
shell snapshot copied `.bashrc` exports into sandboxed commands in the retained probe; 2.1.314
did not. Recommend an explicitly authorized upgrade to 2.1.314 or a later separately checked
version before live computation. A version number alone cannot prove confinement. See
[native compatibility](native-compatibility.md) for the remaining sandbox limits.

## Setup and the authorized parallel run

After the server's approved activation/start procedure, in the owner's normal terminal:

```sh
coldharvest login
coldharvest setup
```

This is an explicitly labelled local development receipt, not GitHub authentication. Choose
**Own native CLI subscription** for both OpenAI and Anthropic, the intended default provider, and
an explicit yes/no answer for the solver seed (preselected yes). Setup stores that intent for the
next start; never-answered accounts remain off. No API key or CH-funded route is needed. Changing
setup later does not alter an existing invocation's pinned seed or provider plan.

Only after separate authorization for the full bounded live workflow, invoke once from the
desired results parent directory:

```sh
coldharvest go
```

The default provider scouts, screens novelty and prepares private prompts. A fresh bounded
novelty pass precedes target reveal; both independent initial solves then run concurrently, with
one task in flight per provider. Critiques start as candidates and their assigned providers become
available. Computation belongs only to enabled native solves. A novelty pass permits an attempt;
it does not certify open status or a proof. Preserve ordinary target eligibility and do not force
Problem 17, clear history, or automatically Continue beyond the initial three candidate cycles.

## Unknown work and rollback

For uncertainty in this new go-v1.4 invocation, preserve evidence and use:

```sh
coldharvest sync
coldharvest resume
```

`sync` transfers retained evidence without provider redispatch. Argumentless `resume` reconciles
only the same account's latest invocation. Do not use it while invocation 10 is latest. Unknown
calls are never automatically repeated. Interactive resume may offer a default-no confirmation to
abandon an exact unknown solve or critique: unseen work may still be running or billed. Declining
keeps that slot available for late reconciliation. Confirmation is final for scheduling; late
evidence stays transferable but cannot reopen the slot. Cancellation does not prove provider work
stopped. A proven pre-submission capacity rejection can retry only on explicit resume.

If several critiques are unknown, another bare resume may be needed after the first abandonment
pauses recovery. Each still needs its own confirmation. After a lost completion acknowledgment,
the client can report an interruption even when the server has completed; sync/resume reconciles
the retained result without another solve. An early retry failure can display an earlier attempt's
execution identifier; inspect private journal bindings for exact attribution. These are retained
C08 P3 limitations, not permission to repeat unknown work.

For rollback, preserve the new artifact and all state first. Use S06 to select the saved v2 policy
bytes for **future starts** on the new server; existing go-v1.4 plans retain their pins and require
a go-v1.4 client. A go-v1.3 client cannot parse the new seed settings, plans or journal fields.
Keep the new client and its state available for reconciliation. After explicit rollback direction,
install the recorded old artifact into a separate disposable prefix using its verified receipt:

```sh
(
set -eu
cd "$CH_CLIENT_SOURCE"
node scripts/install-qualified.mts --receipt "$CH_OLD_PACK_RECEIPT" \
  --receipt-sha256 "$CH_OLD_PACK_RECEIPT_SHA" --prefix "$CH_ROLLBACK_PREFIX"
mkdir -m 700 "$CH_ROLLBACK_CONFIG_HOME" "$CH_ROLLBACK_STATE_HOME"
env XDG_CONFIG_HOME="$CH_ROLLBACK_CONFIG_HOME" XDG_STATE_HOME="$CH_ROLLBACK_STATE_HOME" \
  "$CH_ROLLBACK_PREFIX/bin/coldharvest" login
env XDG_CONFIG_HOME="$CH_ROLLBACK_CONFIG_HOME" XDG_STATE_HOME="$CH_ROLLBACK_STATE_HOME" \
  "$CH_ROLLBACK_PREFIX/bin/coldharvest" setup
)
```

Choose new absolute config/state directories under an existing private parent; `mkdir` must fail
if either already exists. Never point the old package at upgraded state or copy new state into
these roots. Use these same environment variables for every old-client command. Fresh local state
does not bypass the backend's same-account latest-invocation gate: reconcile existing go-v1.4 work
using the retained new client before any separately authorized future start with the v2 policy.
The untouched original state, including invocation 10, remains readable with the new client.

Never resume invocation 10 with either package. Preserve v3 policies, journals, unknown/abandoned
work and private artifacts needed by existing go-v1.4 invocations. Do not restore old validators
or erase state. Disaster recovery is the server's separate empty-target restore procedure.

## Sanitized live receipt

Post only actual observations on client #8,
linked from #15 and server #23/#24:

- Client/server commits and trees, installed tarball/manifest/contract hashes, CI and applied migration checksums.
- Actual policy IDs/hashes for v3, frontier, novelty, harness and seed; pinned seed answer, routes and computation.
- Per task/lane: provider, requested/effective model/effort/thinking, submission certainty, termination,
  elapsed time, tokens/cache/reasoning, retrieval/tool counts and failures, computation commands/failures,
  wall time, output/truncation, scratch/files/budgets, computation log ID/hash, and dated API-equivalent estimates.
- Result kinds, critique verdicts, contributing/failed/abandoned closure, pause/abandonment decisions,
  retained execution/input linkage and actual archive finalization. Mark unavailable separately from zero.

Keep prompt/seed text, research outputs, logs, credentials, session tokens, private paths and backups
out of issue receipts. Unrun routes remain unqualified. The live milestone stays unchecked until
the separately authorized run and its sanitized receipt exist.
