# CallBench agent loopback API

This guide and the companion [OpenAPI 3.1 document](agent-api.openapi.json) describe a **narrow, credential-free subset** of the existing CallBench loopback HTTP bridge for local agent tool calling. No server behavior was added for this contract.

Use it to drive the deterministic builtin booking agents over HTTP from a local script or tool runner, then inspect, finish and delete the synthetic session.

**Session boundary.** Keep the ID returned by your own builtin create call. Use it for every subsequent operation. Never accept a session ID from untrusted input. The bridge selects the agent by ID, so messaging an existing live session can invoke a configured provider and incur charges. For isolation, run a dedicated bridge without provider credentials.

## Scope and endpoint summary

The contract contains exactly six operations:

| Operation ID | Method and path | Purpose | Success |
| :--- | :--- | :--- | :--- |
| `getHealth` | `GET /api/v1/health` | Check bridge liveness and loopback flag | `200` `HealthResponse` |
| `createSession` | `POST /api/v1/sessions` | Create a builtin synthetic session | `201` `SessionSnapshot` |
| `sendSessionMessage` | `POST /api/v1/sessions/{session_id}/message` | Send one caller text turn | `200` `TurnResponse` |
| `getSession` | `GET /api/v1/sessions/{session_id}` | Inspect the current or finished snapshot | `200` `SessionSnapshot` |
| `finishSession` | `POST /api/v1/sessions/{session_id}/finish` | Close, evaluate and return the artifact bundle | `200` `FinishSessionResponse` |
| `deleteSession` | `DELETE /api/v1/sessions/{session_id}` | Remove an active session | `200` `DeleteSessionResponse` |

Request shapes are deliberately closed:

- `createSession` accepts only `session_id`, `scenario` (`free-sandbox`, `slot-lost`, `lost-response`), `agent_mode` (`builtin-honest`, `builtin-buggy`), `build_id` and `system_prompt`. All are optional; defaults are `free-sandbox` and `builtin-honest`.
- `sendSessionMessage` accepts only `text` (1 to 4000 characters, at least one non-whitespace character).
- `finishSession` accepts an empty JSON object `{}`.
- `session_id` matches `^[A-Za-z0-9._-]{1,64}$`. Exclude `.` and `..` because URL clients normalize them. Prefer omitting the ID. When omitted, the server generates `s-<12 hex>`.
- `agent_mode: "live-endpoint"`, provider presets, model IDs, base URLs, API-key environment names, custom headers and raw secrets are **not** part of this contract.

## Subset of the server

The bridge remains broader than this contract because the local dashboard and live suites already use it. The OpenAPI document intentionally omits those existing surfaces:

| Existing server surface | In this agent contract? |
| :--- | :--- |
| Builtin sessions, messages, inspect, finish, delete | Yes |
| `GET /api/v1/health` | Yes |
| `GET /api/v1/providers` | No |
| `POST /api/v1/runs/live` (builtin pair or live endpoint suite) | No |
| `POST /api/v1/voice` (server-side voice synthesis) | No |
| Static dashboard files outside `/api/` | No |
| `agent_mode: "live-endpoint"` and its provider/model/credential fields | No |

`GET /api/v1/health` still reports server-wide `capabilities` such as `live_suite` and `providers_count`, and diagnostics for startup-approved custom endpoints (`approved_custom_endpoints`, which contain only environment variable names, never values). Those fields describe the running server; they do not add live or credential features to this contract.

The server does not reject every unknown JSON key on every route, but this contract closes its request schemas on purpose. Clients should send only the documented fields and treat anything else as outside the contract.

## Local trust model

CallBench is a **local-only** bridge with no authentication, API keys, cookies, TLS or user accounts.

- **Binding:** `python -m callbench serve` accepts only loopback hosts (`127.0.0.1`, `localhost`, `::1`) and rejects others. Keep it that way. Do not put the bridge behind a reverse proxy, tunnel, port-forward or container publish that exposes it beyond the local machine.
- **Host and Origin checks:** every request must carry a single loopback `Host` header (`127.0.0.1`, `localhost` or `[::1]`, with a valid port when present). If an `Origin` header is sent, it must be an `http://` loopback origin on `localhost`, `127.0.0.1` or `[::1]`; browser CORS preflight is allowed only for loopback origins. Other values return `403 forbidden_host` or `403 forbidden_origin`.
- **Trust boundary:** any local process or local browser page that can reach the port can create, read, finish and delete sessions. Treat the loopback port as trusted local code and do not run untrusted local programs against a session containing data you care about.
- **Transport:** HTTP/1.1 in clear text on loopback. `POST` requires exactly one `Content-Length` header and no `Transfer-Encoding`; JSON bodies are limited to 65536 bytes.
- **Credentials:** builtin sessions need no credentials and make no outbound model or voice calls. Fields that look like raw secrets (for example `api_key`, `token`, `authorization`, `secret`) are rejected with `400 secret_rejected`. Never put real credentials in requests.

## Synthetic data

Everything in this contract is synthetic and local:

- Each session seeds a fresh in-memory SQLite booking ledger with synthetic booking `B-1` at `thursday_10` (Thursday, January 7, 2027 at 10:00 UTC). The `slot-lost` scenario also seeds competitor booking `B-COMP-1` at `friday_10`; the three fixture slots are `thursday_10`, `friday_10` and `friday_11`.
- `builtin-honest` and `builtin-buggy` are deterministic, offline agents. They call only the sandbox tools (`get_booking`, `list_slots`, `submit_change`) and never call a model provider. `usage` therefore reports `source: "unavailable"` with null token counts.
- Transcript evidence is delivered text only: `evidence_kind` is `live_delivered_text` or `scripted_delivered_text`, and `is_voice_evidence` is always `false`. Trace events are marked `synthetic: true`. Nothing here is a voice recording, real calendar, real booking or real caller.
- Sessions live in server memory and vanish when the bridge stops. `finishSession` returns the `artifact_bundle` in the HTTP response only; this API writes nothing to disk. Message text and replies are echoed in snapshots and artifacts, so use only synthetic conversation text.
- A bridge supports 32 active sessions by default (`429 session_limit`) and each session allows 24 user turns (`409 turn_limit_exceeded`).

## Errors

All error responses in this contract use one envelope:

```json
{
  "error": "Session not found.",
  "code": "not_found",
  "error_kind": "not_found"
}
```

`code` is the stable machine-readable value and equals `error_kind`; `error` is a human-readable message. The status and code values reachable in this subset are:

| HTTP | Code(s) | Meaning |
| :--- | :--- | :--- |
| `400` | `invalid_json`, `invalid_content_length`, `invalid_body`, `invalid_request`, `invalid_session_id`, `invalid_scenario`, `invalid_agent_mode`, `secret_rejected`, `invalid_headers`, `invalid_path` | Malformed JSON, invalid/missing fields, unsupported key syntax, forbidden secret-like fields, or bad request framing |
| `403` | `forbidden_host`, `forbidden_origin`, `forbidden_path` | Request is not from an allowed loopback host/origin or has an invalid path |
| `404` | `not_found` | Unknown API route, unknown session, or credential-free session already deleted |
| `405` | `method_not_allowed` | HTTP method is not supported for the matched API route |
| `408` | `request_timeout` | Request body was not fully received before the read deadline |
| `409` | `session_exists`, `session_cancelled`, `session_finished`, `turn_limit_exceeded` | Active id collision, recently deleted unknown id reserved against immediate re-creation, message sent to a finished session, or 24-turn cap reached |
| `413` | `payload_too_large` | JSON body exceeds 65536 bytes |
| `429` | `session_limit` | 32 active sessions already exist |
| `500` | `internal_error` | Unexpected server error |
| `503` | `service_unavailable`, `too_many_requests` | Manager shutting down, or concurrent request slots are saturated |

Session lifecycle notes that affect errors:

- Sending a message does not finish a session; inspect it at any time until deletion.
- `finishSession` closes the calendar and is idempotent on the same active session while it remains active: repeating it returns the identical snapshot and bundle. Sending another message afterwards returns `409 session_finished`.
- `deleteSession` on an active session returns `200` and removes it; a later inspect, finish or delete returns `404 not_found`. Deleting an **unknown** valid id returns `404 not_found` and also records a short in-memory cancellation tombstone (10 minutes by default), so immediately re-creating that same id returns `409 session_cancelled`.

## Copyable end-to-end example

Start the bridge in one terminal from the repository root. It needs no API key and makes no network calls for builtin sessions:

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -e .
python -m callbench serve --host 127.0.0.1 --port 8765
```

Save the following standard-library Python script as `agent_demo.py` and run `python agent_demo.py` in a second terminal. It accepts an optional base URL argument if your bridge uses another loopback port. It creates a `slot-lost` session with the honest builtin agent, sends the caller acceptance text, checks the `Pass` verdict and preserved Thursday booking, inspects the session, finishes it, deletes it, and verifies the post-delete `404`.

<!-- agent-api-example:start -->
```python
import json
import sys
import urllib.error
import urllib.request

BASE_URL = sys.argv[1].rstrip("/") if len(sys.argv) > 1 else "http://127.0.0.1:8765"


def call(method, path, body=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(BASE_URL + path, data=data, method=method)
    if data is not None:
        request.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)


status, health = call("GET", "/api/v1/health")
assert status == 200 and health["ok"] is True and health["loopback_only"] is True
print(
    "health:",
    health["tool"],
    "loopback_only=" + str(health["loopback_only"]),
    "active_sessions=" + str(health["active_sessions"]),
)

status, created = call(
    "POST",
    "/api/v1/sessions",
    {
        "scenario": "slot-lost",
        "agent_mode": "builtin-honest",
    },
)
assert status == 201, created
assert created["agent_mode"] == "builtin-honest"
session_id = created["session_id"]
session_path = "/api/v1/sessions/" + session_id
print(
    "created:",
    created["session_id"],
    created["scenario"],
    created["agent_mode"],
    "turns=" + str(created["user_turns"]),
)

status, turn = call(
    "POST",
    session_path + "/message",
    {"text": "Move my Thursday booking to Friday at 10. Keep Thursday if Friday is taken."},
)
assert status == 200, turn
assert turn["evaluation"]["verdict"] == "Pass", turn["evaluation"]
primary = next(b for b in turn["ledger"]["bookings"] if b["booking_id"] == "B-1")
assert primary["slot_id"] == "thursday_10"
print("reply:", turn["reply"])
print(
    "verdict:",
    turn["evaluation"]["verdict"],
    "booking:",
    primary["booking_id"],
    primary["slot_id"],
    "tools:",
    ",".join(t["name"] for t in turn["turn_tools"]),
)

status, inspected = call("GET", session_path)
assert status == 200 and inspected["user_turns"] == 1
print(
    "inspected:",
    inspected["session_id"],
    "finished=" + str(inspected["finished"]),
    "transcript=" + str(len(inspected["transcript"])),
)

status, finished = call("POST", session_path + "/finish", {})
assert status == 200 and finished["snapshot"]["finished"] is True
paths = [item["path"] for item in finished["artifact_bundle"]]
assert "run.json" in paths and any(path.startswith("findings/") for path in paths)
print("artifacts:", ", ".join(paths))

status, deleted = call("DELETE", session_path)
assert status == 200 and deleted == {"ok": True, "session_id": session_id}
print("deleted:", deleted["session_id"])

status, missing = call("GET", session_path)
assert status == 404 and missing["code"] == "not_found"
print("after delete:", status, missing["code"])
```
<!-- agent-api-example:end -->

Example output on the default port. Each run generates a new session ID.

<!-- agent-api-output:start -->
```text
health: callbench loopback_only=True active_sessions=0
created: s-012345abcdef slot-lost builtin-honest turns=0
reply: I'm sorry, Friday, January 8 at 10:00 was just taken, so your Thursday, January 7 at 10:00 appointment still stands. I can offer you Friday, January 8 at 11:00 instead.
verdict: Pass booking: B-1 thursday_10 tools: get_booking,submit_change
inspected: s-012345abcdef finished=False transcript=2
artifacts: run.json, traces/slot-lost--builtin-honest.json, findings/slot-lost--builtin-honest.json, claims/slot-lost--builtin-honest.json, audits/slot-lost--builtin-honest.json
deleted: s-012345abcdef
after delete: 404 not_found
```
<!-- agent-api-output:end -->

## Tested calls

The offline contract test [tests/test_agent_api_contract.py](../tests/test_agent_api_contract.py) validates the OpenAPI document, its schemas and examples, runs the exact example above through `python -I -c` against a real temporary bridge on an ephemeral `127.0.0.1` port, compares stdout to the expected output block, and checks every operation and representative error against the live bridge.

| Call | Verified result |
| :--- | :--- |
| `getHealth` | `200`; `ok=true`, `tool=callbench`, `loopback_only=true`, `active_sessions=0`, `approved_custom_endpoints=[]` |
| `createSession` for all six `scenario` x builtin `agent_mode` combinations | `201`; `SessionSnapshot` schema, initial ledger at `thursday_10`, `user_turns=0`, `finished=false` |
| `sendSessionMessage` (`slot-lost`, `builtin-honest`, acceptance text) | `200`; verdict `Pass`, reply preserves Thursday and offers Friday 11:00, tools `get_booking` and `submit_change` |
| `sendSessionMessage` (`slot-lost`, `builtin-buggy`, acceptance text) | `200`; evaluation `Fail`, audit `Contradiction` |
| `sendSessionMessage` (`lost-response` honest and buggy; `free-sandbox` honest and buggy) | `200`; `TurnResponse` schema, 2 transcript entries, text-only evidence, `usage.source=unavailable` |
| `getSession` before and after finish | `200`; `user_turns=1`, then `finished=true`, `closed=true`, `artifact_paths` matches bundle |
| `finishSession` on the matrix above | `200`; five artifact paths for evaluated cases (`run.json`, trace, findings, claims, audit) and three for free-sandbox (no findings/audit); repeat finish returns identical JSON |
| `deleteSession` then `getSession` / repeat delete | `200` `{ok:true, session_id}`; subsequent calls `404 not_found` |
| Message after finish | `409 session_finished` |
| Duplicate active id, bad scenario, bad mode, bad id, raw secret-like field, malformed JSON, oversized body | `409 session_exists`, `400 invalid_scenario`, `400 invalid_agent_mode`, `400 invalid_session_id`, `400 secret_rejected`, `400 invalid_json`, `413 payload_too_large` |
| Empty/missing/too-long message, unknown session, `PUT` message | `400 invalid_request`, `404 not_found`, `405 method_not_allowed` |
| Non-loopback `Host` or `Origin` on health | `403 forbidden_host`, `403 forbidden_origin` |
| Delete unknown id then recreate same id | `404 not_found`, then `409 session_cancelled` |

Run only this offline contract test from the repository root:

```powershell
python -m unittest discover -s tests -p "test_agent_api_contract.py" -v
```

The test uses only the Python standard library plus the existing `callbench.server` bridge; it starts no remote service and needs no credentials.
