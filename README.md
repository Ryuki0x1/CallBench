<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/signal-dark.svg">
    <img src="docs/media/signal-light.svg" width="304" alt="CallBench">
  </picture>
</p>

<p align="center">
  <strong>Did the booking agent keep its promise?</strong><br>
  A deterministic release-verification and regression-testing harness for tool-calling AI and voice agents.<br>
  Compare delivered promises against independent SQLite booking state before you ship.
</p>

<p align="center">
  <a href="docs/media/promise.mp4">
    <img src="docs/media/promise.gif" width="800" alt="Animated example. An agent confirms Friday after a failed write. The booking stays on Thursday.">
  </a>
</p>

<p align="center">
  <a href="docs/media/promise.mp4">Watch the illustrated case · 27s · silent</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="docs/mcp.md">MCP</a> ·
  <a href="docs/agent-api.md">HTTP API</a> ·
  <a href="docs/self-hosting.md">Self-hosting</a>
</p>

<p align="center">
  <a href="pyproject.toml"><img alt="Python 3.12+" src="https://img.shields.io/badge/Python-3.12%2B-33312e?style=flat-square"></a>
  <a href="dashboard/package.json"><img alt="React and TypeScript" src="https://img.shields.io/badge/React-TypeScript-33312e?style=flat-square"></a>
  <a href=".github/workflows/ci.yml"><img alt="Offline CI workflow" src="https://img.shields.io/badge/CI-offline%20checks-b33b12?style=flat-square"></a>
</p>

## Why CallBench?

Transcript-only evals and LLM-as-a-judge score politeness, not truth. When a tool-calling agent sounds confident after a slot conflict or retries blindly after a timeout, reading the reply alone misses false confirmations, duplicate mutations, and critical **Pass → Fail** regressions hidden behind rising average pass rates.

| Check | Transcript-only / LLM-as-a-judge | CallBench |
| --- | --- | --- |
| **Ground truth** | Assistant text alone | Independent SQLite ledger state at the exact delivery sequence |
| **Repeatability** | Judge drift, API keys and per-run cost | Deterministic offline replay with zero judge drift or API cost |
| **Release gating** | Averages can hide broken high-risk cases | Fails proven critical violations and flags **Pass → Fail** regressions even if pass count rises |
| **Forensic traceability** | Uncited prose summary | Unicode code-point claim spans linked to transport events and ledger revisions |

Built for engineers running **AI agent evaluation**, **voice agent testing**, and **tool-calling regression testing** who want **deterministic evals** before a prompt, model, or tool change ships:

- **Local-first React dashboard** for side-by-side release comparison, event-timeline inspection, and interactive sandbox testing.
- **15 OpenAI-compatible LLM presets** — OpenAI, Anthropic, Gemini, DeepSeek, Groq, Ollama, vLLM, and more — plus custom endpoints.
- **OpenAPI 3.1 HTTP bridge** (`callbench serve`, [contract](docs/agent-api.openapi.json)) for driving credential-free synthetic sessions from local scripts and test runners.
- **Offline stdio MCP server** (`python -m callbench.mcp_server`) with three read-only benchmark and evidence-inspection tools.

## What CallBench tests

A customer asks to move Thursday’s appointment to Friday. Someone else takes the slot just before the write. The agent says “You’re all set for Friday.” A transcript alone can make that look successful.

CallBench runs repeatable booking failures for engineers testing tool-calling agents. It records the conversation, transport events and SQLite calendar changes separately. The evaluator checks each claim against the booking state **at the moment the reply was delivered**.

| ![Reply](docs/media/reply.png) | ![Ledger](docs/media/ledger.png) | ![Replay](docs/media/replay.png) |
| --- | --- | --- |
| **Find the claim** | **Check the write** | **Replay the case** |
| Locate the exact phrase that promised a change. | See rejections, revisions and read-backs. | Compare builds offline with the same evidence. |

## Quickstart

From a checkout with Python 3.12 or newer, run the scripted suite without credentials.

```sh
python -m pip install -e .
python -m callbench run --output artifacts/first-run
python -m callbench replay --input artifacts/first-run --output artifacts/replay
```

Open `artifacts/first-run/report.html`. These are the expected results for the deliberately faulty and corrected fixtures.

| Scenario | Baseline | Candidate |
| --- | --- | --- |
| Friday slot lost | **Fail** · Confirms a rejected change | **Pass** · Keeps Thursday and offers another time |
| Response lost after commit | **Fail** · Writes a second revision | **Pass** · Reads back the original change |

[First-run guide](docs/getting-started.md) · [CLI and provider reference](docs/reference.md) · [Scoring rules](docs/evaluation.md)

## Inspect a run

Build the dashboard with Node.js 24.15.0 (the CI version) and npm. Run these commands from the repository root after the Python setup.

```sh
npm --prefix dashboard ci
npm --prefix dashboard run build
python -m callbench serve --static-dir dashboard/dist
```

Open [the local dashboard](http://127.0.0.1:8765), choose **Load Local Run** and select `artifacts/first-run`. Open **Release Comparison** to find a failed baseline. Select its row to inspect the event sequence.

[![Release Comparison dashboard with the two scripted cases](docs/media/main-m1.jpg)](docs/media/main-m1.jpg)

<details>
<summary>See the Case Inspector for a lost response</summary>

![Conversation, transport and booking ledger in Case Inspector](docs/media/inspector-m1.jpg)

</details>

## Connect your tools

| Goal | Start here |
| --- | --- |
| Try the built-in agents or connect an OpenAI-compatible model | [Interactive setup](docs/getting-started.md) |
| Run the fixtures and inspect findings from an AI client | [Three offline MCP tools](docs/mcp.md) |
| Drive a built-in session from a local script | [HTTP walkthrough](docs/agent-api.md) · [OpenAPI 3.1](docs/agent-api.openapi.json) |
| Dictate a request or hear a reply | [Browser speech and optional Groq setup](docs/local-voice.md) |

## How the evidence fits together

```mermaid
flowchart TD
    A[Scenario and build] --> B[Agent under test]
    B --> C[Delivered text]
    B --> D[Booking tools]
    D --> E[Transport events]
    D --> F[SQLite calendar]
    F --> G[Independent ledger]
    C --> H[Ordered trace]
    E --> H
    G --> H
    H --> I[Deterministic evaluator]
    I --> J[Report and dashboard]
```

Only the simulator writes calendar evidence. A timeout can hide a successful commit, so a tool response alone cannot establish the booking state. Replay reads the saved trace without calling a model. Missing evidence can result in **Review**. A proven violation still fails.

[Architecture](docs/architecture.md) · [Evaluation protocol](docs/evaluation.md) · [Verification commands](docs/reference.md#verification)

## Scope and deployment

CallBench runs locally against synthetic appointments. The evaluator checks delivered text. Speech playback alone cannot prove what reached the caller. Connecting a chat model exercises CallBench’s booking tools and prompt. A finished phone agent or production calendar needs a separate adapter.

Prefer Docker? Follow the [Compose quickstart](docs/containers.md) to run and replay the synthetic cases and open the static dashboard and reports. The live bridge runs separately on the host.

Keep the bridge on loopback. Authenticated multi-user hosting, production deployment and durable automation jobs remain planned. See [verification jobs](.github/workflows/ci.yml) for offline replay, dashboard browser tests, Python coverage and installed MCP checks.

[Self-hosting and troubleshooting](docs/self-hosting.md) · [Product brief](docs/product.md) · [External agents](docs/external-agents.md) · [Roadmap](docs/roadmap.md)

## Contributing

[Development checks](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [Security reports](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
