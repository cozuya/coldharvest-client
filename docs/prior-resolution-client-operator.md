# Prior-resolution client operator handoff

Historical OpenAI-only go-v1.3 procedure. For the current dual go-v1.4 rollout, use the
[next-version handoff](next-version-client-operator.md); invocation 10 must never be resumed.

This procedure prepares the first OpenAI-only local workflow. The reviewed client
package/receipt and source commit/tree come from client #11
and [server #22](https://github.com/cozuya/coldharvest/issues/22). These identifiers
must be populated from the completed qualification receipt before installation.
Preparation does not authorize replacing the installed client, policy activation,
a native upgrade, or inference. Run the application in the owner's normal terminal.

## Preserve the current state and select the exact package

Stop only the owner's active client workflow before changing its installation.
Preserve the current installed package and its content manifest for rollback, plus
ColdHarvest's configuration, private state/journals/evidence, and existing research
workspaces. The paths and XDG fallbacks are in [local development](local-research-development.md).
Do not delete locks, pending inputs, unknown dispatches or archives to obtain a clean start.
Record the currently resolved `coldharvest` and optional `ch` paths. A foreign `ch`
command must remain untouched; use `coldharvest` if the optional shortcut is unavailable.

The final receipt supplies `CH_CLIENT_SOURCE` (a clean checkout of the exact accepted
client commit), `CH_PACK_RECEIPT` (the retained absolute `packed.json`) and
`CH_PACK_RECEIPT_SHA` (its SHA-256). That manifest binds the tarball SHA-256 and every
installed package file. Its tarball is the actual artifact used by the installed
coupled tests. Keep the receipt and tarball together at their recorded absolute paths;
if moved, create and independently verify a relocated receipt and record its new hash.

After explicit installation approval:

```sh
cd "$CH_CLIENT_SOURCE"
node scripts/install-qualified.mts --receipt "$CH_PACK_RECEIPT" \
  --receipt-sha256 "$CH_PACK_RECEIPT_SHA"
coldharvest --version
```

This installer verifies the approved receipt, tarball and installed content without
rebuilding. It refuses a foreign package/canonical command and reports shortcut
availability. A rehearsal uses `--prefix "$CH_DISPOSABLE_PREFIX"` instead. Matching
`--version` alone is insufficient: development builds share a version. The root
public offline-preview package is separate and cannot run this workflow.

## Server publication and first-plan readiness

Follow the exact server-owned [backup, forward migration, staging, activation and rollback procedure](https://github.com/cozuya/coldharvest/blob/11b435062cead431fb595e8269eece736b76736d/docs/prior-resolution-operator.md).
Do not seed, edit old policy versions, change the owner databases during tests, or
copy a test policy ID into a real receipt. Server runtime commit is
`11b435062cead431fb595e8269eece736b76736d`; contract-export commit is separately
`64f76ee59e8baeea35ce34f0efc8fa25d55f42b3`.

For this owner's current checkout, the [verified backup, migration 0006 and login receipt](https://github.com/cozuya/coldharvest/issues/22#issuecomment-6479612466)
already covers the forward migration. Preserve that backup and inspect current status;
do not repeat the historical schema-0005 export against the upgraded database. The
[remaining capability diagnosis](https://github.com/cozuya/coldharvest/issues/22#issuecomment-6479818287)
records an active legacy policy with OpenAI disabled. The pending rollout is the
qualified client installation and deliberate staging/activation of the prepared
OpenAI policy. Those actions still require separate owner approval.

The prepared first plan is OpenAI subscription only, OpenAI default, Anthropic and
API-key modes disabled. Screen: `gpt-6-luna` / `low`; scout, preparation, solve and
critique: `gpt-6-astra` / `max`. The screen stops on observed output OR reasoning
usage above 4,096, after 20 minutes, or above 16 search / 20 fetch / 36 total tools.
Observed overshoot is a retained failure, not a hard native generation cap. Other
roles retain 100 tools / 90 minutes. No frontier novelty run comes first.

Before inference, choose a new private directory beneath an existing private parent:

```sh
cd "$CH_CLIENT_SOURCE"
node scripts/openai-readiness.mts --state "$CH_NEW_READINESS_DIR"
```

This records the installed Codex version (not gated) and checks subscription authentication,
model/effort catalog and effective restricted configuration in two metadata passes
per model. It creates no thread/turn, inference or quota request. Save `readiness.json`.
A missing control or unsupported model/effort stops with the named capability and observed
version (`OPENAI_READINESS_STOP … detail=…`); do not substitute,
downgrade, change funding or upgrade globally as part of this command. Readiness
is not live qualification. Runtime also checks every role in the actual pinned plan
before scouting; the standalone check does not prove server policy activation.

Start the configured backend with the server's explicit local identity/receipt
setup, using its documented launcher. If its port is occupied, identify the owner
of that service; do not start a second backend or stop an unrelated service.

```sh
coldharvest login
coldharvest setup
```

Choose OpenAI **Own native CLI subscription**, Anthropic **Disabled**, and OpenAI
is then the automatic default; the default-provider prompt appears only when both
providers are enabled. Review contribution consent and the stored preferences. No API
key or CH credits are required. If setup is already correct, preserve it. The server's documented health/smoke checks and login do not authorize research.

## Optional bounded screen smoke, only after explicit inference approval

After server staging, create a new owned 0600 `smoke-policies.json` under an owned
0700 directory. Its values come from the actual staging receipts, not fixture IDs:

```json
{
  "modelsFile": "/absolute/private/policies/models.json",
  "noveltyFile": "/absolute/private/policies/novelty.json",
  "modelPolicy": { "id": "ACTUAL-STAGED-V2-WRAPPER-UUID", "sha256": "ACTUAL-WRAPPER-SHA256" },
  "promptPolicy": { "id": "ACTUAL-STAGED-NOVELTY-UUID", "sha256": "ACTUAL-NOVELTY-SHA256" }
}
```

The model reference is the new v2 wrapper, not the frontier base. Offline preparation
verifies exact file hashes, the linked prompt, OpenAI-only routes and approved screen
controls. It combines the staged instructions with a self-contained, already-solved
prime-number target; it neither selects nor retries catalog Problem 17.

```sh
cd "$CH_CLIENT_SOURCE"
node scripts/prepare-screen-smoke.mts --policies "$CH_SMOKE_POLICIES" \
  --out "$CH_NEW_SMOKE_REQUEST"
# The following command consumes subscription usage; run only after explicit approval.
node scripts/native-smoke.mts --authorize-native-usage \
  --request "$CH_NEW_SMOKE_REQUEST" --state "$CH_NEW_SMOKE_STATE"
```

The smoke adds a 60-second execution ceiling within the pinned screen limits and
retains all private input/captures/outcome in its new state directory. A forced stop
is not success and must not be retried blindly. Inspect the retained outcome before
any further authorization. This is a standalone native adapter smoke with locally
assigned task/context IDs, **not** a server-issued workflow, Mongo/archive receipt,
or scientific accuracy benchmark. File-hash agreement alone does not prove staging
publication; compare with the server's actual publication receipts first.

## First full workflow and unknown outcomes

After separate full-workflow authorization, with the activated policy and exact
installed package recorded, invoke once from the desired parent results directory:

```sh
coldharvest go
```

The backend must issue the Luna/low screen under the pinned profile before revealing
a target and starting Astra/max preparation/solve/critique. Ordinary history-based
eligibility must exclude earlier Problem 17 work; never clear history, force that
selection or implicitly create another attempt. A pass means no credible exact-scope
resolution was found in the bounded checked sources; it permits an attempt and does
not certify novelty or open status. A specific unresolved lead is incomplete;
execution faults remain failures. Do not automatically Continue beyond the initial
three authorized search cycles.

If a request/dispatch outcome is uncertain, preserve its receipt and use the supported
latest-invocation reconciliation, not another `go`:

```sh
coldharvest sync
coldharvest resume
```

`sync` transfers retained evidence without provider redispatch. `resume` takes no
arguments and may continue the already authorized workflow only when the server
permits it. An unresolved unknown call stays blocked; no timeout, smaller budget,
installation change or policy rollover grants a new solve. Do not delete journals
or switch accounts to bypass it.

For rollback, preserve the new package and all state first. Server rollback selects
saved policy bytes for future invocations; existing plans remain pinned. Reinstall
only a previously recorded compatible package from its verified manifest, after
explicit direction. A pre-profile client cannot resume profiled research. Never
restore old database validators over the upgraded owner pair or erase unknown work.

## Sanitized receipt

Post only client/server commit+tree, tarball/receipt/contract/corpus hashes, published
policy references, requested/effective controls, provider/access route, observed
retrieval counts (including failures), timing/token/cache/reasoning measurements and
dated API-equivalent estimate components or unavailable. Include scientific verdict
versus execution termination, exact input/continuation/dispatch linkage, required
reviews and actual Mongo/archive finalization. Keep prompts, research bytes, credentials,
session identifiers and backup contents private. Publish to client #11/#8 and server
#22. Native/API routes without an actual live receipt remain unqualified. The routine
screen goal of well below $1 API-equivalent remains unevaluated until live observations.


## First OpenAI runtime failure and repair

The first operator run accepted Astra/max but stopped on an MCP resource-listing event before
recording retrieval. The live route remains unqualified. Use a package whose receipt includes
the C08 direct-web runtime repair and rerun metadata readiness from that exact source; an old
receipt confirms only the old controls. The updated receipt names each checked model's `retrievalRuntime`
(`codex-direct-web-v0.164.0` for Luna and `gpt-6-astra`; `codex-builtin-web-item-v0.172.0` for `gpt-6.3-astra`,
which keeps its built-in search, client #42) and still says `liveQualified: false`.

Preserve the failed invocation and its private evidence. Sync may transfer retained outcomes;
resume must not redispatch work whose execution is unknown. A fresh `go` is a separately
authorized new invocation, not a retry hidden inside recovery. No server migration or policy
change is required for this adapter repair. Install only the newly qualified package after
operator approval, then run the actual application in the normal terminal.
