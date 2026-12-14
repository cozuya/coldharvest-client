# Local API keys

With **Local API key** selected in `ch setup`, ColdHarvest runs Claude Code for Anthropic and Codex for OpenAI. The configured model runs on the participant's API account. Solves have the sandbox authorized by their plan. The same access mode can be used for verification and publication when offered by the active policy.

The client supplies the selected provider's credential to its native CLI through the process environment. API-key sessions use an isolated native configuration directory. Research inputs, command environments, captures and uploads must stay credential-free. Usage reports estimate the participant’s API bill in USD at published list rates. Claude Code’s cost figure is also a list-price estimate. The actual charge stays unavailable unless the provider reports a billed amount. An incomplete observation retains its lower bound or unknown status.

Historical direct-execution receipts retain their original request allowances and accounting. The client can use their retained evidence for recovery. New executions require a native CLI route from go-v2.21 or later.
