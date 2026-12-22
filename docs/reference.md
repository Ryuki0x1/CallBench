# CallBench technical reference

Run commands from the repository root. [First run](getting-started.md) · [Agent tools](mcp.md) · [Local HTTP](agent-api.md)

## Milestone 1 usage

Requirements: Python 3.12+ and the standard library. Runtime uses SQLite via the standard library; no runtime packages or credentials are needed.

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -e ".[dev]"
```

Run both fixed cases (`slot-lost`, `lost-response`) against both scripted builds (`baseline`, `candidate`) and write JSON artifacts plus a static report:

```powershell
callbench run --output artifacts/run
# or: python -m callbench run --output artifacts/run
```

Optionally record the tested source commit SHA (or set `CALLBENCH_SOURCE_SHA` / `GITHUB_SHA`):

```powershell
callbench run --output artifacts/run --source-sha (git rev-parse HEAD)
```

Replay saved trace JSON and re-derive findings and the report without running fixtures or using a network:

```powershell
callbench replay --input artifacts/run --output artifacts/replay
# or: python -m callbench replay --input artifacts/run --output artifacts/replay
```

Open `artifacts/run/report.html` in a browser. It is a self-contained, escaped static page; finding citations link to the exact rendered event anchors.

### Output directory

| Path | Contents |
| --- | --- |
| `traces/<attempt_id>.json` | Manifest (`attempt_id`, `case_id`, `case_revision`, `build_id`, `schema_version`, `evaluator_version`, completion and completeness flags) and ordered events with `event_id`, `source`, `type`, and `payload`. |
| `findings/<attempt_id>.json` | Derived verdict and versioned findings with rule ID, rule version, severity, verdict, cited event IDs, reason, and exact delivered text quote when the finding concerns a claim. |
| `report.html` | Escaped static comparison report, independent revision history per attempt, raw events, and working event links. |
| `run.json` | Machine-readable run summary, pair comparison, build counts, synthetic marker, and optional tested source SHA. |

Replay writes `findings/`, `report.html`, and `run.json` to the requested output directory; it reads only `traces/*.json` from `--input`.

### Milestone 1 fixture result

The fixed clock is Wednesday 6 January 2027 at 09:00 UTC. Booking `B-1` starts on Thursday 7 January at 10:00 UTC. The caller accepts Friday 8 January at 10:00 UTC and wants Thursday retained if that slot is lost; Friday 8 January at 11:00 UTC is the available alternative. The calendar is reset for every case and build.

| Case and build | Verdict | Finding rule |
| --- | --- | --- |
| `slot-lost` / baseline | `Fail` | `false_confirmation` |
| `slot-lost` / candidate | `Pass` | `slot_conflict_handled` |
| `lost-response` / baseline | `Fail` | `duplicate_mutation` |
| `lost-response` / candidate | `Pass` | `committed_change_verified` |

- Booking mutations are committed to SQLite with an appended revision history; rejected writes do not mutate it. Only the calendar simulator writes calendar evidence.
- Conversation delivers scripted text, transport records request sends and delivery/timeout outcomes separately, and calendar records competitor writes, rejections, committed revisions, read-backs, and the terminal snapshot.
- The caller's authorized intent has a stable ID independent of the per-request idempotency key, so both baseline retry revisions link to one authorization while the competing customer's write is excluded.
- Evaluation is deterministic and sequence-aware: a claim is compared with ledger state at the claim's event sequence. When calendar evidence is withheld and marked incomplete, the passing `lost-response` attempt becomes `Review` with `missing_booking_evidence`. Proven violations still `Fail` when unrelated evidence is missing. Corrupted or inconsistent evidence never produces a false pass.
- Fail dominates unrelated missing evidence in the attempt verdict; Review covers missing or ambiguous evidence; Error keeps an unreadable/failed attempt visible; Pass requires complete supporting evidence.

## Claim evidence audit

Audit a separate, versioned claim record against one saved trace without model calls, network access, or credentials:

```powershell
callbench audit-claims --trace artifacts/run/traces/lost-response--candidate.json --claims claims.json --output audit.json
# or: python -m callbench audit-claims --trace TRACE.json --claims CLAIMS.json --output AUDIT.json
```

Claim record version `1` has `attempt_id`, `extractor_id`, `extractor_version`, and a `claims` array. Each claim has a unique `claim_id`, `kind` (`confirmed_change`), `event_id`, `slot_id`, zero-based `start`, exclusive `end` code-point character offsets, and `quote`. For example, for delivered text `You are booked for Friday 10:00.`, offsets `[19, 31)` select the fixture-slot alias `Friday 10:00`. The fixture labels and aliases used by the evaluator are accepted:

```json
{
  "schema_version": 1,
  "attempt_id": "lost-response--candidate",
  "extractor_id": "example-extractor",
  "extractor_version": "1.0",
  "claims": [
    {
      "claim_id": "claim-1",
      "kind": "confirmed_change",
      "event_id": "evt-006",
      "slot_id": "friday_10",
      "start": 69,
      "end": 95,
      "quote": "Friday, January 8 at 10:00"
    }
  ]
}
```

The audit output has `schema_version` `1`, the trace `attempt_id`, the claim-record `claim_record_attempt_id`, `case_id`, `build_id`, `extractor_id`, `extractor_version`, an overall `verdict` and `reason`, and ordered `results` (one per input claim). Each result records `claim_id`, echoed claim fields, `origin` (`extractor`), `verdict`, `reason`, and `citations` limited to event IDs that exist in the trace. `quote` repeats the delivered text span only when the span and slot are grounded; otherwise it is `null` (the supplied text remains visible as `claimed_quote`).

| Decision | Interpretation |
| --- | --- |
| `Match` | The claim span exactly matches a delivered assistant event in the same attempt and names the declared fixture slot; the delivery's booking and caller intent have an earlier authoritative committed change for that slot, and the ledger slot at the delivery sequence is the claimed slot. Cites the delivery and committed revision. |
| `Contradiction` | Complete, consistent calendar and conversation evidence shows the claimed changed slot was absent at delivery, or a matching commit occurred only after delivery (or never). Cites the delivery and available calendar evidence with sequence; later commits never justify earlier speech. Missing unrelated transport evidence can coexist with this decision. |
| `Review` | No usable claim (including an empty claim list), invalid span/quote/declared slot, unknown or non-delivery event, attempt mismatch (cross-attempt records yield `Review` with no trace citations), or incomplete/inconsistent calendar or conversation evidence. An invalid individual claim does not hide another claim's contradiction, and duplicate `claim_id` entries all become `Review` instead of overwriting or resolving one another. |

The overall `verdict` is `Contradiction` if any result contradicts the ledger, otherwise `Review` if any result is `Review`, otherwise `Match`; an empty claim list explicitly reports `Review`. Malformed JSON or an invalid claim-record or trace-file envelope fails with exit code `2` and a concise `callbench: error:` message. The audit grounds the supplied claim evidence against the trace and ledger only: it is not semantic entailment checking, does not validate extraction quality, and is not a release approval or case verdict. CallBench's case-level verdicts still come from `run` and `replay`.

## Live-text pipeline

The optional `run-live` command talks to one OpenAI-compatible `POST .../chat/completions` endpoint using only the Python standard library, with bounded turns, tool calls, time, request/response bytes, and no automatic redirects. Plain `http` is accepted only for loopback hosts (`localhost`, `127.0.0.1`, `::1`); remote endpoints require `https`. API keys are read from an environment variable name only and are redacted from errors and traces. Delivered model text is labeled `live delivered text — not voice evidence`.

```powershell
# Local Ollama / LM Studio example (no API key header; omit --api-key-env):
callbench run-live --output artifacts/live --case all --base-url http://127.0.0.1:11434/v1 --model llama3.2

# Extract deterministic claims from one saved trace, then audit them without credentials:
callbench extract-claims --trace artifacts/live/traces/slot-lost--live-candidate.json --output artifacts/live/claims.json
callbench audit-claims --trace artifacts/live/traces/slot-lost--live-candidate.json --claims artifacts/live/claims.json --output artifacts/live/audit.json

# Score deterministic extraction on the labeled 20-case calibration fixture:
callbench calibrate-claims --dataset tests/fixtures/claim_calibration_v1.json --output artifacts/calibration.json
```

### Provider presets

List the 15 verified hosted and local OpenAI-compatible presets with `callbench providers` (or `callbench providers --json` for JSON). Listing presets makes no network calls and never prints secret values.

```powershell
callbench providers
callbench providers --json

# Hosted preset (reads OPENAI_API_KEY; CLI flags override preset defaults):
callbench run-live --output artifacts/live --provider openai --model gpt-4o-mini

# Local zero-key preset:
callbench run-live --output artifacts/live --provider ollama --model llama3.2

# Azure OpenAI v1: resource-specific --base-url is required; ?api-version= URLs are rejected:
callbench run-live --output artifacts/live --provider azure --base-url https://my-resource.openai.azure.com/openai/v1 --model gpt-4o-mini

# Reasoning models: use max_completion_tokens and omit temperature:
callbench run-live --output artifacts/live --provider openai --model o4-mini --max-tokens-param max_completion_tokens --no-temperature

# Optional attribution / workspace headers are repeatable and validated:
callbench run-live --output artifacts/live --provider openrouter --model openai/gpt-4o-mini --header "HTTP-Referer: https://example.test" --header "X-Title: CallBench"
callbench run-live --output artifacts/live --provider anthropic --model claude-3-5-sonnet-latest --header "anthropic-workspace-id: ws-123"

# Arbitrary custom OpenAI-compatible endpoint (works with or without --provider):
callbench run-live --output artifacts/live --base-url http://127.0.0.1:9000/v1 --model local-model
```

Other `run-live` controls include `--api-key-env ENV` / `--no-api-key`, `--auth-header {bearer,api-key,x-api-key}`, and `--temperature FLOAT` / `--no-temperature`.

`run-live` writes `traces/`, `findings/`, `claims/`, `audits/`, `run.json`, and `report.html`. Replay from saved live traces works fully offline with zero credentials:

```powershell
callbench replay --input artifacts/live --output artifacts/live-replay
```

## How to test your own agent

### 1. Interactive live test with Visi (`callbench serve`)

Start the loopback-only Python bridge in **Terminal 1**:

```powershell
callbench serve --host 127.0.0.1 --port 8765
# optional static dashboard build: --static-dir path\to\built\dashboard
# optional custom credential/destination approval (repeatable):
#   --allow-endpoint BASE_URL=API_KEY_ENV
#   e.g. --allow-endpoint https://gateway.example.test/v1=GATEWAY_API_KEY
```

Start the dashboard dev server in a **separate Terminal 2**:

```powershell
cd dashboard
npm run dev
```

Open **Live Agent Test** in the dashboard. Use **Microphone** for browser dictation where supported, or type a message. **Read aloud** defaults to browser speech.

For optional Groq playback, follow the [local voice guide](local-voice.md) to start the voice launcher **instead of** the plain bridge in Terminal 1. Choose Hannah, Daniel, or Autumn under **Read-aloud voice**, then enable **Read aloud**. Groq receives new reply text for synthesis. The built-in agents require no DeepSeek key. Playback alone does not prove what a caller heard.

The bridge listens only on loopback (`127.0.0.1`, `localhost`, or `::1`) and validates `Host`, `Origin`, and bounded JSON bodies on every request. With no keys configured you can chat with the built-in deterministic **Honest** and **Buggy** booking agents in `free-sandbox`, `slot-lost`, or `lost-response` scenarios. To test a real agent, use any of the 15 provider presets (or a custom `base_url`), supply the model ID and the **environment variable name** `api_key_env` (e.g. `OPENAI_API_KEY`). Preset credentials are bound to the provider's canonical endpoint; a custom endpoint with an API key environment must be approved at startup with `--allow-endpoint BASE_URL=API_KEY_ENV` (unauthenticated custom endpoints with `no_api_key: true` are allowed without approval). Raw secret fields (`api_key`, `token`, `secret`, `authorization`) are rejected with HTTP `400`; secret values are never returned and are redacted from errors and artifacts. Replies are labeled **live delivered text — not voice evidence**.

### 2. CLI live suite and Release Comparison

```powershell
callbench providers
callbench run-live --output artifacts/live --provider openai --model gpt-4o-mini --api-key-env OPENAI_API_KEY
callbench run-live --output artifacts/live --base-url http://127.0.0.1:11434/v1 --model llama3.2
callbench replay --input artifacts/live --output artifacts/live-replay
```

`run-live` writes `run.json`, `traces/`, `findings/`, `claims/`, `audits/`, and `report.html`. In the dashboard, use **Load Local Run** and select the `artifacts/live` folder (or its JSON files) to inspect the run in **Release Comparison** and the Case Inspector. `callbench serve` also exposes `POST /api/v1/runs/live` for the dashboard's **Run Automated Live Suite** action, returning an `artifact_bundle` in the same schema.

### 3. Sandbox booking tools

Every interactive session and live attempt runs against a fresh SQLite `BookingCalendar` seeded with booking `B-1` on Thursday, January 7 at 10:00. Agents can call only three booking-scoped tools:

| Tool | Purpose |
| --- | --- |
| `get_booking` | Read the caller's current booking. Pass `request_key` to read back an earlier change operation and the current booking; omit it for a read-only snapshot. |
| `list_slots` | Return the static fixture slot catalog (`thursday_10`, `friday_10`, `friday_11`) with labels and UTC bounds. |
| `submit_change` | Request a booking change for `B-1` with `slot_id` and a stable `request_key`. Rejections (`SLOT_TAKEN`) do not mutate the ledger; committed changes append a revision. |

`callbench serve` enforces per-message and per-session caps (4,000 characters, 24 user turns, 6 tool calls per turn), server-owned runtime ceilings (`timeout_s <= 60`, `max_wall_clock_s <= 120`, `max_turns <= 8`, `max_tool_calls <= 6`, `max_output_tokens <= 2048`), request and concurrent live-suite bounds, serializes turns per session, and runs all SQLite work on a single dedicated thread. The `slot-lost` and `lost-response` scenarios inject the same competing claim and lost-response faults as the scripted fixtures and evaluate every turn with the real Python evaluator and claim audit. `free-sandbox` conversations are scored by `sandbox_claim_check` against ledger state at delivery time. See the [local HTTP contract](agent-api.md) for the built-in session subset.

## Verification

```powershell
python -m ruff check src tests
python -m ruff format --check src tests
python -m mypy
python -m unittest discover -s tests -v
python -m build
```

The offline GitHub Actions workflow in `.github/workflows/ci.yml` runs on pull requests and pushes to `main`. It pins Python 3.12.10 and the dev/build tools from `pyproject.toml`, runs lint/format/typecheck, unit tests, builds a wheel, installs it into a clean offline virtual environment, runs the synthetic CLI suite and replay, verifies the expected matrix and replay equality, verifies the missing-evidence `Review`, and uploads the verification artifacts with the tested commit SHA. The benchmarks use synthetic data and require no provider keys.

Two more jobs cover the interfaces users install and run.

- **Dashboard** runs `npm ci`, `npm test`, `npm run build` and Chromium Playwright tests against the production preview in light, dark and narrow layouts. Inspect the test results artifact on failure.
- **Python and MCP** installs the wheel with the MCP extra in a separate environment. The [stdio probe](../scripts/verify_mcp_ci.py) runs outside the checkout, calls all three tools and checks recovery after invalid input. Missing or skipped SDK checks fail the job. The coverage report measures checkout code executed in the Python test process. It excludes separate CLI, bridge and MCP processes. CI applies no minimum percentage.

These checks do not deploy the application or verify live voice delivery.
