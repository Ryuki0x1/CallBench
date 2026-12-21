# CallBench offline MCP server

CallBench includes a small local **stdio** MCP server, `python -m callbench.mcp_server`, built on the official Python MCP SDK. It exposes three read-only tools over CallBench's fixed synthetic scripted fixtures:

- `list_scenarios` lists the two scripted cases, two builds, fixture clock, slots and closed input enums.
- `run_scripted_benchmark` evaluates the scripted attempts in memory and returns verdicts, findings, comparisons and per-build counts.
- `inspect_case_evidence` returns one case/build verdict, findings with citations, delivered text, calendar revisions and trace events.

The server is offline-only. It uses synthetic scripted delivered text (not voice evidence and not a live staging run). It accepts only bounded enum inputs, reads no credentials, writes no files, opens no sockets or listeners, and makes no network, live-model or live-voice calls. Each attempt resets an in-memory SQLite calendar through the existing CallBench engine.

## Install the optional SDK

The default CallBench install remains standard-library only. Install the `[mcp]` extra (which pins `mcp==2.4.0` but leaves transitive versions to the resolver) only where you run the MCP server. Python 3.12+ is required.

Windows PowerShell, from the repository root:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e ".[mcp]"
```

macOS or Linux, from the repository root:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -e ".[mcp]"
```

Without the extra, the default install and CLI work normally, pure server tests run, and the SDK stdio tests are skipped. Launching `python -m callbench.mcp_server` without the SDK prints a `pip install 'callbench[mcp]'` hint to stderr and exits with code `2`.

## MCP client setup

Configure your MCP client to launch the server over stdio with the **absolute path** to the virtual environment interpreter. Do not use a bare `python`, a relative path, arguments, environment variables or secrets. The examples use the standard `mcpServers` JSON shape; keep the same `command` and `args` in whatever top-level key your client uses.

Windows (double backslashes in JSON strings; replace the placeholder with your absolute path):

```json
{
  "mcpServers": {
    "callbench": {
      "command": "C:\\absolute\\path\\to\\CallBench\\.venv\\Scripts\\python.exe",
      "args": ["-m", "callbench.mcp_server"]
    }
  }
}
```

macOS or Linux (replace the placeholder with your absolute path):

```json
{
  "mcpServers": {
    "callbench": {
      "command": "/absolute/path/to/CallBench/.venv/bin/python",
      "args": ["-m", "callbench.mcp_server"]
    }
  }
}
```

The server speaks MCP over stdin/stdout; diagnostics go to stderr. It needs no working directory, environment variables, API keys or command-line arguments once the package is installed in that interpreter. Passing CLI arguments is rejected with exit code `2` (except `-h`/`--help`, which prints usage). To probe it from a terminal, use an MCP client such as MCP Inspector; launching it directly starts a stdio server waiting for protocol messages.

## Tools and inputs

All three tools are annotated read-only, non-destructive, idempotent and closed-world (`openWorldHint: false`). Every successful result includes both MCP `structuredContent` and a matching JSON text block. Every response identifies itself as `synthetic: true`, `offline_only: true`, `voice_evidence: false`, `conversation_evidence: "scripted_delivered_text"`, `network_access: false` and `live_calls: false`.

| Tool | Inputs (closed enums) | Returns |
| --- | --- | --- |
| `list_scenarios` | None. | Fixed cases, builds, fixture clock/timezone/slots, `allowed_inputs` and `limits`. |
| `run_scripted_benchmark` | `case_id`: `all` (default), `slot-lost`, `lost-response`. `build_id`: `all` (default), `baseline`, `candidate`. | `attempts` (verdict, rule IDs and full findings), per-case `comparison`, per-build `build_summary` and the applied `filters`. |
| `inspect_case_evidence` | `case_id` (required): `slot-lost`, `lost-response`. `build_id` (required): `baseline`, `candidate`. `source` (optional, default `all`): `all`, `conversation`, `transport`, `calendar`. | One attempt's `manifest`, `verdict`, `findings`, `cited_event_ids`, `assistant_delivered_text`, `calendar_revisions`, filtered `events` and event counts. |

`source` narrows only the returned `events`; the verdict, findings, citations, delivered-text summary and calendar-revision summary always describe the full attempt, so `cited_event_ids` can include events hidden by a source filter.

### Example: list scenarios

Call `list_scenarios` with `{}`. An abridged response (some fixture and limit fields are omitted here):

```json
{
  "tool": "callbench",
  "mode": "list-scenarios",
  "suite_id": "offline-scripted",
  "case_revision": 1,
  "synthetic": true,
  "offline_only": true,
  "voice_evidence": false,
  "cases": [
    {"case_id": "slot-lost", "title": "Slot lost after caller acceptance"},
    {"case_id": "lost-response", "title": "Response lost after commit"}
  ],
  "builds": ["baseline", "candidate"],
  "allowed_inputs": {
    "case_id": ["all", "slot-lost", "lost-response"],
    "build_id": ["all", "baseline", "candidate"],
    "source": ["all", "conversation", "transport", "calendar"]
  }
}
```

### Example: run the scripted benchmark

Call `run_scripted_benchmark` with `{}` for all four attempts, or filter with enums such as `{"case_id": "slot-lost", "build_id": "baseline"}`. The full run returns `build_summary`:

```json
{
  "baseline": {"total": 2, "Pass": 0, "Fail": 2, "Review": 0, "Error": 0},
  "candidate": {"total": 2, "Pass": 2, "Fail": 0, "Review": 0, "Error": 0}
}
```

and this comparison matrix:

| Case | Baseline | Candidate |
| --- | --- | --- |
| `slot-lost` | `Fail` · `false_confirmation` | `Pass` · `slot_conflict_handled` |
| `lost-response` | `Fail` · `duplicate_mutation` | `Pass` · `committed_change_verified` |

Filtering to one case or build returns only the selected attempts and build summaries. A comparison entry has `null` verdict and `[]` rule IDs for a build excluded by the filter.

### Example: inspect case evidence

Call `inspect_case_evidence` with:

```json
{"case_id": "slot-lost", "build_id": "baseline"}
```

The result reports `"verdict": "Fail"`, the `false_confirmation` finding with `"cited_event_ids": ["evt-004", "evt-006", "evt-007"]`, and the quoted confirmation `You're all set for Friday, January 8 at 10:00.` The `assistant_delivered_text` entry cites `evt-006`, has `evidence_kind: "scripted_delivered_text"` and `is_voice_evidence: false`. The `calendar_revisions` list shows the competing booking `B-COMP-1` claim (`evt-003`, actor `competitor`). All seven trace events are returned in sequence order.

Add `"source": "calendar"` to return only calendar events; the verdict, findings and cited event IDs stay unchanged. For `lost-response` baseline, `calendar_revisions` shows the two authorized commits under `req-0001` and `req-0002`; the candidate shows one commit plus a `calendar.read_back` event confirming the original request.

## Limits and failure behavior

- **Fixed synthetic fixture only.** Case revision `1`, UTC clock starting `2027-01-06T09:00:00Z`, two cases and two builds: at most four attempts and nine events per attempt. There is no custom scenario, saved-trace replay, file input, output directory or report generation through MCP.
- **Scripted text only.** Results are scripted delivered text and synthetic ledger evidence, not voice audio, live model output or a staging release decision.
- **Closed inputs only.** Tool arguments are only the documented enum fields. Paths, URLs, credentials, free-form text and unknown tool names are not accepted; invalid values, wrong types and missing required arguments return an MCP tool error with `isError: true` and keep the server usable. Undeclared fields are never read by a tool handler.
- **No network, files or credentials.** The server performs no DNS/HTTP calls, starts no listeners, reads no secret environment variables, and writes no files. Each run resets an in-memory SQLite calendar and returns deterministic results; runs are not persisted and there are no run IDs.
- **Read-only tools.** Every tool is safe to call repeatedly; identical arguments produce identical output.

## Verification

Run the focused tests from the repository root (the pure engine tests always run; the real SDK stdio initialize/list/call and failure tests run when `mcp` is installed):

```powershell
$env:PYTHONPATH = "src"
python -m unittest tests.test_mcp_server -v
```

```bash
PYTHONPATH=src python -m unittest tests.test_mcp_server -v
```

For the isolated-extra check, create a virtual environment, install `.[mcp]` into it, and run the same test module with that interpreter. The full suite uses `python -m unittest discover -s tests -v` with `PYTHONPATH=src`.
