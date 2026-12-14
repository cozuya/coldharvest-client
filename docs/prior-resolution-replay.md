# Prior-resolution replay and accounting evidence

`test/fixtures/prior-resolution-v1.json` is the byte-identical finite shared server
corpus from runtime commit `11b435062cead431fb595e8269eece736b76736d`, originally at
`tests/fixtures/bytes/prior-resolution-v1.json`. SHA-256:
`c80c875b5a64a42d46549f74202dd61e9e66bfab6f71f3b84fb2b83e8877bdcc`.
The fixture is excluded from formatting/text normalization. It contains only
public/synthetic extracts, no owner transcript or private prompt.

The four `test/coupled/replay-*.test.mts` files register the same 18 cases against
actual client Codex/Claude subscription executors or OpenAI/Anthropic API executors,
bounded protocol emulators, the exact accepted Fastify server and isolated Mongo.
The server supplies the actual task/profile/context; every original private input
is acknowledged before provider invocation. Every case loses the terminal ACK,
restarts the server, replays the original delivery and asserts no provider redispatch,
no extra execution/solve slot, and the durable assessment or retained failure.

| Cases | Required durable result |
| --- | --- |
| Exact prior proof/refutation | `prior_resolution_found`; no solve preparation |
| Completed bounded search; solved sibling/subclass | `check_passed`; preparation allowed, no novelty certification |
| Problem 17 tree theorem, sibling inequalities, odd-order equality wording | Bounded pass on the primary inequality; no claim about current scientific status |
| Specific credible inaccessible resolution lead | `check_incomplete`; no solve preparation |
| Unrelated inaccessible source/unvisited generic citation after targeted retrieval | Bounded pass, not automatic incompleteness |
| Missing/all-failed retrieval or hallucinated citation | Execution failure; no scientific assessment |
| Malformed/truncated structured result | Retained invalid-output failure |
| Citation loop, output exhaustion, task deadline | Retained limit failure; never a pass |

The corpus's fault labels are server completion-route error codes. The client rejects
those executions before attempting a scientific completion, reports the actual
provider/validation failure and verifies the same no-assessment/paused state. A
returned response can carry a failure; returned does not mean scientifically accepted.

Additional native/API unit and coupled tests exercise search/fetch/combined tool and
reasoning limits, unknown/regressed usage, token accounting, failed tools, partial
output, exact Anthropic continuations/lost input ACKs, cancellation and recovery.
`profile-rollover.test.mts` preserves both profiled and legacy plans across publication
and restart; `profile-privacy.test.mts` covers metadata quarantine including old saved
outcomes. Existing legacy journal/archive, latest-only resume, lease/slot and offline
preview suites remain maintained qualification gates.

Reproduce with the exact built disposable server checkout and supported runner:

```sh
COLDHARVEST_TEST_SERVER_ROOT="$CH_TEST_SERVER" pnpm test:coupled --workers 4 \
  --profile "$CH_NEW_REPLAY_REPORT" \
  test/coupled/replay-openai-native.test.mts \
  test/coupled/replay-anthropic-native.test.mts \
  test/coupled/replay-openai-api.test.mts \
  test/coupled/replay-anthropic-api.test.mts
```

The profile directory receives per-route NDJSON rows with corpus hash, scripted
expected/actual labels, actual executor failure, normalized observation, provider
invocation count and measured emulator wall time. Protocol time/usage are scripted
(the fixture clock is fixed); they are not actual provider latency or spend. Numeric
estimate components follow the [dated accounting rules](api-providers.md#dated-api-equivalent-estimates),
with unavailable measurements retained as null. The final external qualification
receipt records counts, agreement, source identities, skips and cleanup; this document
does not predeclare that gate passed.

These tests establish classification agreement with scripted labels and client/server
state semantics. They establish neither cheap-model scientific accuracy, a mathematical
A/B benchmark nor real provider costs. The goal of routine screens well below $1
API-equivalent remains **unevaluated** until bounded live observations are authorized
and retained. No route without an actual live receipt is labeled live-qualified.
