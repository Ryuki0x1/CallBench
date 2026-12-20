# Using CallBench from another tool

**MCP** · Install the optional SDK with `python -m pip install ".[mcp]"` from the repository root. Follow the [MCP client setup](mcp.md) to launch `python -m callbench.mcp_server` over stdio. No dashboard, bridge or credentials are needed. The tools operate on fixed synthetic fixtures.

| Tool | What to ask your AI client |
| --- | --- |
| `list_scenarios` | Which booking failures can I reproduce? |
| `run_scripted_benchmark` | Compare baseline and candidate across both scenarios. |
| `inspect_case_evidence` | Show which booking events contradict the baseline confirmation in slot-lost. |

**Local HTTP** · Start `python -m callbench serve` and follow the [Python example](agent-api.md), or import the [OpenAPI 3.1 contract](agent-api.openapi.json) into a local tool runner. Check health, create a synthetic booking session, send a caller message, inspect the ledger, finish and delete the session. The six operations cover the built-in agents without credentials. Keep the bridge on loopback. The schema describes a subset of the server and does not enforce permissions.
