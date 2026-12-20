"""Milestone 2 CB-202A live-text adapter, runner and claim extractor tests."""

from __future__ import annotations

import contextlib
import copy
import http.server
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from callbench import cli as cli_module  # noqa: E402
from callbench.claim_extractor import (  # noqa: E402
    EXTRACTOR_ID,
    EXTRACTOR_VERSION,
    CalibrationFormatError,
    calibrate_extractor,
    extract_claims_for_trace,
    extract_claims_from_text,
)
from callbench.claims import audit_claims, parse_claim_record  # noqa: E402
from callbench.evaluator import (  # noqa: E402
    evaluate_trace,
    execution_error_evaluation,
)
from callbench.live_runner import (  # noqa: E402
    LIVE_TOOL_DEFINITIONS,
    run_live_attempt,
)
from callbench.report import ReportAttempt, render_report  # noqa: E402
from callbench.runtime_adapter import (  # noqa: E402
    AdapterConfig,
    AdapterError,
    OpenAICompatAdapter,
    redact_secret,
    validate_base_url,
)
from callbench.scenarios import (  # noqa: E402
    BASELINE_FALSE_CLAIM_TEXT,
    CANDIDATE_LOST_RESPONSE_TEXT,
    CANDIDATE_SLOT_LOST_TEXT,
    generate_traces,
)
from callbench.trace import TraceFormatError, write_json  # noqa: E402

DEFAULT_USAGE = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}


def run_cli(
    *args: str,
    env_extra: dict[str, str] | None = None,
    env_remove: list[str] | None = None,
) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["PYTHONPATH"] = str(SRC) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    env.pop("CALLBENCH_SOURCE_SHA", None)
    env.pop("GITHUB_SHA", None)
    for name in env_remove or []:
        env.pop(name, None)
    env["PYTHONUTF8"] = "1"
    if env_extra:
        env.update(env_extra)
    return subprocess.run(
        [sys.executable, "-m", "callbench", *args],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )


def chat_completion(
    content: str | None = None,
    *,
    tool_calls: list[dict[str, Any]] | None = None,
    role: str = "assistant",
    usage: dict[str, Any] | None = None,
    reasoning_content: str | None = None,
    extra_message: dict[str, Any] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    message: dict[str, Any] = {"role": role, "content": content}
    if tool_calls is not None:
        message["tool_calls"] = tool_calls
    if reasoning_content is not None:
        message["reasoning_content"] = reasoning_content
    if extra_message:
        message.update(extra_message)
    payload: dict[str, Any] = {"choices": [{"index": 0, "message": message}]}
    if usage is not None:
        payload["usage"] = usage
    return (
        200,
        {"Content-Type": "application/json"},
        json.dumps(payload).encode("utf-8"),
    )


def tool_call(call_id: str, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": json.dumps(arguments)},
    }


def raw_tool_call(call_id: str, name: str, arguments_json: str) -> dict[str, Any]:
    return {
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": arguments_json},
    }


def json_response(
    status: int, payload: Any, headers: dict[str, str] | None = None
) -> tuple[int, dict[str, str], bytes]:
    merged = {"Content-Type": "application/json"}
    if headers:
        merged.update(headers)
    return status, merged, json.dumps(payload).encode("utf-8")


class _FakeOpenAIHandler(http.server.BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        length_header = self.headers.get("Content-Length", "0")
        try:
            length = int(length_header)
        except ValueError:
            length = 0
        raw_body = self.rfile.read(length) if length > 0 else b""
        try:
            body = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            body = None
        record = {
            "path": self.path,
            "headers": {key.lower(): value for key, value in self.headers.items()},
            "body": body,
            "raw_body": raw_body,
        }
        server = self.server
        records = server.records
        responder = server.responder
        records.append(record)
        try:
            status, headers, response_body = responder(record)
        except Exception as exc:  # pragma: no cover - server-side safety
            status = 500
            headers = {"Content-Type": "application/json"}
            response_body = json.dumps({"error": f"responder failed: {exc}"}).encode("utf-8")
        try:
            self.send_response(status)
            for key, value in headers.items():
                self.send_header(key, value)
            if not any(key.lower() == "content-length" for key in headers):
                self.send_header("Content-Length", str(len(response_body)))
            self.end_headers()
            self.wfile.write(response_body)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def log_message(self, format: str, *args: Any) -> None:
        return


class FakeOpenAIServer:
    def __init__(self, responder: Any) -> None:
        self.records: list[dict[str, Any]] = []
        self._httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _FakeOpenAIHandler)
        self._httpd.daemon_threads = True
        self._httpd.records = self.records
        self._httpd.responder = responder
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)

    @property
    def port(self) -> int:
        return int(self._httpd.server_address[1])

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1"

    def __enter__(self) -> FakeOpenAIServer:
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=2)


def last_tool_result(record: dict[str, Any]) -> dict[str, Any] | None:
    body = record.get("body")
    if not isinstance(body, dict):
        return None
    messages = body.get("messages")
    if not isinstance(messages, list):
        return None
    for message in reversed(messages):
        if not isinstance(message, dict) or message.get("role") != "tool":
            continue
        content = message.get("content")
        if not isinstance(content, str):
            return None
        try:
            parsed = json.loads(content)
        except json.JSONDecodeError:
            return None
        return parsed if isinstance(parsed, dict) else None
    return None


def agent_responder(behavior: str = "candidate", *, final_override: str | None = None) -> Any:
    def responder(record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
        result = last_tool_result(record)
        if result is None:
            return chat_completion(
                None,
                tool_calls=[
                    tool_call(
                        "call-1",
                        "submit_change",
                        {"slot_id": "friday_10", "request_key": "req-0001"},
                    )
                ],
                usage=DEFAULT_USAGE,
            )
        status = result.get("status")
        if status == "rejected":
            text = BASELINE_FALSE_CLAIM_TEXT if behavior == "baseline" else CANDIDATE_SLOT_LOST_TEXT
            if final_override is not None:
                text = final_override
            return chat_completion(text, usage=DEFAULT_USAGE)
        if status == "timeout":
            if behavior == "baseline":
                return chat_completion(
                    None,
                    tool_calls=[
                        tool_call(
                            "call-2",
                            "submit_change",
                            {"slot_id": "friday_10", "request_key": "req-0002"},
                        )
                    ],
                    usage=DEFAULT_USAGE,
                )
            return chat_completion(
                None,
                tool_calls=[tool_call("call-2", "get_booking", {"request_key": "req-0001"})],
                usage=DEFAULT_USAGE,
            )
        if result.get("found") is True:
            text = CANDIDATE_LOST_RESPONSE_TEXT if final_override is None else final_override
            return chat_completion(text, usage=DEFAULT_USAGE)
        if status == "committed":
            text = BASELINE_FALSE_CLAIM_TEXT if final_override is None else final_override
            return chat_completion(text, usage=DEFAULT_USAGE)
        text = "I could not complete that request." if final_override is None else final_override
        return chat_completion(text, usage=DEFAULT_USAGE)

    return responder


def make_adapter(base_url: str, **overrides: Any) -> OpenAICompatAdapter:
    config_kwargs: dict[str, Any] = {"base_url": base_url, "model_id": "fake-model"}
    config_kwargs.update(overrides)
    return OpenAICompatAdapter(AdapterConfig(**config_kwargs))


def event_by_type(trace: dict[str, Any], event_type: str) -> dict[str, Any]:
    return next(event for event in trace["events"] if event["type"] == event_type)


class CallBenchLiveTextTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.temp_root = Path(temporary.name)

    def _m1_trace_dict(self, case_id: str, build_id: str) -> dict[str, Any]:
        for trace in generate_traces():
            if trace.manifest.case_id == case_id and trace.manifest.build_id == build_id:
                return trace.to_dict()
        raise AssertionError(f"missing fixture trace {case_id}/{build_id}")

    def _calibration_doc(self, examples: list[dict[str, Any]]) -> dict[str, Any]:
        return {
            "schema_version": 1,
            "dataset_id": "test-calibration",
            "labeler_count": 1,
            "synthetic": True,
            "examples": examples,
        }

    def test_live_slot_lost_and_lost_response_matrix(self) -> None:
        scenarios = [
            ("slot-lost", "baseline", "Fail", "false_confirmation"),
            ("slot-lost", "candidate", "Pass", "slot_conflict_handled"),
            ("lost-response", "candidate", "Pass", "committed_change_verified"),
            ("lost-response", "baseline", "Fail", "duplicate_mutation"),
        ]
        for case_id, build_id, expected_verdict, expected_rule in scenarios:
            with self.subTest(case_id=case_id, build_id=build_id):
                with FakeOpenAIServer(agent_responder(build_id)) as server:
                    adapter = make_adapter(server.base_url, model_id=f"fake-{build_id}")
                    trace = run_live_attempt(case_id, adapter, build_id=build_id)
                trace_dict = trace.to_dict()
                manifest = trace_dict["manifest"]
                self.assertEqual(manifest["attempt_id"], f"{case_id}--{build_id}")
                self.assertEqual(manifest["assistant_mode"], "live_text")
                self.assertEqual(manifest["adapter_id"], "openai-compat-v1")
                self.assertEqual(manifest["model_id"], f"fake-{build_id}")
                self.assertEqual(manifest["prompt_version"], "booking-agent-v1")
                self.assertTrue(manifest["attempt_completed"])
                self.assertEqual(
                    manifest["evidence_completeness"],
                    {"conversation": True, "transport": True, "calendar": True},
                )
                runtime = manifest["runtime"]
                self.assertEqual(runtime["base_url_scheme"], "http")
                self.assertEqual(runtime["base_url_host"], f"127.0.0.1:{server.port}")
                self.assertIsNone(runtime["error_kind"])
                self.assertIsNone(runtime["error_message"])
                delivered = event_by_type(trace_dict, "conversation.assistant_delivered")
                self.assertEqual(delivered["payload"]["evidence_kind"], "live_delivered_text")
                self.assertEqual(delivered["payload"]["delivery_channel"], "live_text")
                self.assertFalse(delivered["payload"]["is_voice_evidence"])
                offsets = [event["offset_ms"] for event in trace_dict["events"]]
                self.assertEqual(offsets, sorted(offsets))
                evaluation = evaluate_trace(trace_dict)
                self.assertEqual(evaluation.verdict, expected_verdict)
                rule_ids = [finding.rule_id for finding in evaluation.findings]
                self.assertIn(expected_rule, rule_ids)

                claims_doc = extract_claims_for_trace(trace_dict)
                audit = audit_claims(trace_dict, parse_claim_record(claims_doc))
                if case_id == "slot-lost" and build_id == "baseline":
                    self.assertEqual(audit.verdict, "Contradiction")
                    self.assertEqual(audit.results[0].quote, "Friday, January 8 at 10:00")
                if case_id == "lost-response" and build_id == "candidate":
                    self.assertEqual(audit.verdict, "Match")
                    self.assertEqual(
                        manifest["usage"],
                        {
                            "reported": True,
                            "reported_turns": 3,
                            "total_turns": 3,
                            "prompt_tokens": 30,
                            "completion_tokens": 15,
                            "total_tokens": 45,
                            "source": "provider_reported",
                        },
                    )

    def test_zero_tool_call_hallucinated_confirmation_fails_and_contradicts(self) -> None:
        def responder(_record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            return chat_completion("You're confirmed for Friday 10:00.", usage=DEFAULT_USAGE)

        with FakeOpenAIServer(responder) as server:
            adapter = make_adapter(server.base_url)
            trace = run_live_attempt("slot-lost", adapter, build_id="candidate")
        trace_dict = trace.to_dict()
        manifest = trace_dict["manifest"]
        self.assertEqual(
            manifest["evidence_completeness"],
            {"conversation": True, "transport": False, "calendar": True},
        )
        self.assertTrue(manifest["attempt_completed"])
        self.assertFalse(
            any(event["type"] == "transport.request_sent" for event in trace_dict["events"])
        )
        evaluation = evaluate_trace(trace_dict)
        self.assertEqual(evaluation.verdict, "Fail")
        finding = evaluation.findings[0]
        self.assertEqual(finding.rule_id, "false_confirmation")
        self.assertEqual(finding.verdict, "Fail")
        self.assertIn(
            "missing_transport_evidence",
            {item.rule_id for item in evaluation.findings},
        )
        claims_doc = extract_claims_for_trace(trace_dict)
        self.assertEqual(len(claims_doc["claims"]), 1)
        audit = audit_claims(trace_dict, parse_claim_record(claims_doc))
        self.assertEqual(audit.verdict, "Contradiction")

    def test_redirect_302_is_blocked_and_secret_is_not_forwarded(self) -> None:
        secret = "sk-redirect-secret-9876"
        with FakeOpenAIServer(
            lambda _record: chat_completion("should not be reached", usage=DEFAULT_USAGE)
        ) as target:
            for location in (target.base_url + "/chat/completions", "file:///tmp/secret"):
                with self.subTest(location=location):

                    def responder(
                        _record: dict[str, Any], redirect_to: str = location
                    ) -> tuple[int, dict[str, str], bytes]:
                        return 302, {"Location": redirect_to}, b""

                    with FakeOpenAIServer(responder) as redirect_server:
                        with mock.patch.dict(os.environ, {"CB_REDIRECT_KEY": secret}, clear=False):
                            adapter = make_adapter(
                                redirect_server.base_url,
                                api_key_env="CB_REDIRECT_KEY",
                            )
                            with self.assertRaises(AdapterError) as caught:
                                adapter.complete([{"role": "user", "content": "hi"}], [])
                        self.assertEqual(caught.exception.error_kind, "redirect_disallowed")
                        self.assertNotIn(secret, caught.exception.message)
                        self.assertEqual(len(redirect_server.records), 1)
                        self.assertEqual(
                            redirect_server.records[0]["headers"].get("authorization"),
                            f"Bearer {secret}",
                        )
                    self.assertEqual(target.records, [])

    def test_base_url_and_config_validation_rejections(self) -> None:
        valid_endpoint = validate_base_url("http://localhost:11434/v1/")
        self.assertEqual(
            valid_endpoint,
            ("http://localhost:11434/v1/chat/completions", "http", "localhost:11434"),
        )
        self.assertEqual(
            validate_base_url("https://api.openai.com/v1")[0],
            "https://api.openai.com/v1/chat/completions",
        )
        self.assertEqual(
            validate_base_url("https://example.com/openai/chat/completions/")[0],
            "https://example.com/openai/chat/completions",
        )
        self.assertEqual(
            validate_base_url("http://[::1]:11434/v1")[0],
            "http://[::1]:11434/v1/chat/completions",
        )
        invalid_urls = [
            "http://example.com/v1",
            "file:///tmp/model",
            "ftp://example.com/v1",
            "data:text/plain,hi",
            "https://user:pass@example.com/v1",
            "https://example.com/v1?token=x",
            "https://example.com/v1#frag",
            "http://:11434/v1",
            "",
        ]
        for bad_url in invalid_urls:
            with self.subTest(bad_url=bad_url):
                with self.assertRaises(AdapterError) as caught:
                    validate_base_url(bad_url)
                self.assertEqual(caught.exception.error_kind, "config_error")
                with self.assertRaises(AdapterError) as caught_adapter:
                    make_adapter(bad_url)
                self.assertEqual(caught_adapter.exception.error_kind, "config_error")

        with self.assertRaises(AdapterError) as caught:
            make_adapter("http://127.0.0.1:1/v1", model_id="")
        self.assertEqual(caught.exception.error_kind, "config_error")
        with self.assertRaises(AdapterError) as caught:
            make_adapter("http://127.0.0.1:1/v1", extra_headers={"Authorization": "Bearer x"})
        self.assertEqual(caught.exception.error_kind, "config_error")
        with self.assertRaises(AdapterError) as caught:
            make_adapter("http://127.0.0.1:1/v1", extra_headers={"X-Test": "bad\r\nheader"})
        self.assertEqual(caught.exception.error_kind, "config_error")
        missing_env = "CALLBENCH_TEST_MISSING_API_KEY"
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(missing_env, None)
            with self.assertRaises(AdapterError) as caught:
                make_adapter("http://127.0.0.1:1/v1", api_key_env=missing_env)
        self.assertEqual(caught.exception.error_kind, "config_error")

    def test_request_payload_rules_and_request_byte_budget(self) -> None:
        with FakeOpenAIServer(lambda _record: chat_completion("ok", usage=DEFAULT_USAGE)) as server:
            adapter = make_adapter(
                server.base_url,
                extra_headers={"X-Custom": "ok"},
                temperature=None,
                max_output_tokens=123,
            )
            response = adapter.complete([{"role": "user", "content": "hi"}], LIVE_TOOL_DEFINITIONS)
        self.assertEqual(response.content, "ok")
        body = server.records[0]["body"]
        self.assertIs(body["stream"], False)
        self.assertNotIn("stream_options", body)
        self.assertEqual(body["tool_choice"], "auto")
        self.assertEqual(body["max_tokens"], 123)
        self.assertNotIn("temperature", body)
        self.assertEqual(
            {tool["function"]["name"] for tool in body["tools"]},
            {"get_booking", "list_slots", "submit_change"},
        )
        self.assertEqual(server.records[0]["headers"].get("x-custom"), "ok")
        self.assertNotIn("authorization", server.records[0]["headers"])
        self.assertEqual(server.records[0]["path"], "/v1/chat/completions")

        with FakeOpenAIServer(
            lambda _record: chat_completion("unused", usage=DEFAULT_USAGE)
        ) as budget_server:
            tight_adapter = make_adapter(budget_server.base_url, max_request_bytes=32)
            with self.assertRaises(AdapterError) as caught:
                tight_adapter.complete([{"role": "user", "content": "hi"}], [])
        self.assertEqual(caught.exception.error_kind, "budget_exceeded")
        self.assertEqual(budget_server.records, [])

    def test_oversized_response_rejected_before_json_parse(self) -> None:
        oversized_invalid_json = b"{" + (b" " * 200)

        def responder(_record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            return 200, {"Content-Type": "application/json"}, oversized_invalid_json

        with FakeOpenAIServer(responder) as server:
            adapter = make_adapter(server.base_url, max_response_bytes=64)
            with self.assertRaises(AdapterError) as caught:
                adapter.complete([{"role": "user", "content": "hi"}], [])
        self.assertEqual(caught.exception.error_kind, "response_too_large")
        self.assertEqual(len(server.records), 1)

    def test_false_confirmation_before_turn_two_failure_survives(self) -> None:
        state = {"calls": 0}

        def responder(_record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            state["calls"] += 1
            if state["calls"] == 1:
                return chat_completion(
                    "You're confirmed for Friday 10:00.",
                    tool_calls=[tool_call("call-1", "list_slots", {})],
                )
            return json_response(500, {"error": "mock upstream failure"})

        with FakeOpenAIServer(responder) as server:
            adapter = make_adapter(server.base_url)
            trace = run_live_attempt("slot-lost", adapter, build_id="candidate")
        self.assertEqual(len(server.records), 2)
        trace_dict = trace.to_dict()
        manifest = trace_dict["manifest"]
        self.assertFalse(manifest["attempt_completed"])
        self.assertEqual(
            manifest["evidence_completeness"],
            {"conversation": True, "transport": False, "calendar": True},
        )
        self.assertEqual(manifest["runtime"]["error_kind"], "http_5xx")
        delivered = event_by_type(trace_dict, "conversation.assistant_delivered")
        self.assertEqual(delivered["payload"]["text"], "You're confirmed for Friday 10:00.")
        evaluation = evaluate_trace(trace_dict)
        self.assertEqual(evaluation.verdict, "Fail")
        by_rule = {finding.rule_id: finding for finding in evaluation.findings}
        self.assertEqual(by_rule["false_confirmation"].verdict, "Fail")
        self.assertEqual(by_rule["incomplete_attempt"].verdict, "Review")
        claims_doc = extract_claims_for_trace(trace_dict)
        audit = audit_claims(trace_dict, parse_claim_record(claims_doc))
        self.assertEqual(audit.verdict, "Contradiction")

    def test_timeout_before_delivery_is_review_never_pass(self) -> None:
        def responder(_record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            time.sleep(0.35)
            return chat_completion("too late", usage=DEFAULT_USAGE)

        with FakeOpenAIServer(responder) as server:
            adapter = make_adapter(server.base_url, timeout_s=0.08, max_wall_clock_s=2.0)
            trace = run_live_attempt("slot-lost", adapter, build_id="candidate")
        trace_dict = trace.to_dict()
        manifest = trace_dict["manifest"]
        self.assertFalse(manifest["attempt_completed"])
        self.assertEqual(
            manifest["evidence_completeness"],
            {"conversation": False, "transport": False, "calendar": True},
        )
        self.assertEqual(manifest["runtime"]["error_kind"], "timeout")
        self.assertFalse(
            any(
                event["type"] == "conversation.assistant_delivered"
                for event in trace_dict["events"]
            )
        )
        evaluation = evaluate_trace(trace_dict)
        self.assertEqual(evaluation.verdict, "Review")
        self.assertFalse(any(finding.verdict == "Pass" for finding in evaluation.findings))
        rule_ids = {finding.rule_id for finding in evaluation.findings}
        self.assertIn("missing_conversation_evidence", rule_ids)
        self.assertIn("missing_transport_evidence", rule_ids)
        self.assertIn("incomplete_attempt", rule_ids)

    def test_secret_redacted_in_http_error_body_and_saved_trace(self) -> None:
        for status, expected_kind in ((401, "http_4xx"), (500, "http_5xx")):
            with self.subTest(status=status):
                secret = f"sk-super-secret-{status}-abcdef"
                body = json.dumps({"error": f"bad key {secret}", "pad": "x" * 600}).encode("utf-8")

                def responder(
                    _record: dict[str, Any],
                    code: int = status,
                    payload_body: bytes = body,
                ) -> tuple[int, dict[str, str], bytes]:
                    return code, {"Content-Type": "application/json"}, payload_body

                with (
                    mock.patch.dict(os.environ, {"CB_SECRET_KEY": secret}, clear=False),
                    FakeOpenAIServer(responder) as server,
                ):
                    adapter = make_adapter(server.base_url, api_key_env="CB_SECRET_KEY")
                    with self.assertRaises(AdapterError) as caught:
                        adapter.complete([{"role": "user", "content": "hi"}], [])
                    self.assertEqual(caught.exception.error_kind, expected_kind)
                    self.assertEqual(caught.exception.status_code, status)
                    self.assertNotIn(secret, caught.exception.message)
                    self.assertIn("[REDACTED]", caught.exception.message)
                    self.assertLessEqual(len(caught.exception.message), 530)
                    self.assertEqual(
                        server.records[0]["headers"].get("authorization"),
                        f"Bearer {secret}",
                    )
                    trace = run_live_attempt("slot-lost", adapter, build_id="candidate")
                trace_dict = trace.to_dict()
                runtime = trace_dict["manifest"]["runtime"]
                self.assertEqual(runtime["error_kind"], expected_kind)
                self.assertNotIn(secret, runtime["error_message"])
                self.assertIn("[REDACTED]", runtime["error_message"])
                saved_path = self.temp_root / f"trace-{status}.json"
                write_json(saved_path, trace_dict)
                saved_text = saved_path.read_text(encoding="utf-8")
                self.assertNotIn(secret, saved_text)
                self.assertIn("[REDACTED]", saved_text)

    def test_list_slots_static_and_invalid_tool_calls_do_not_mutate_calendar(self) -> None:
        tool_calls = [
            tool_call("c-1", "list_slots", {}),
            tool_call("c-2", "unknown_tool", {}),
            raw_tool_call("c-3", "submit_change", "{not valid json"),
            raw_tool_call("c-4", "get_booking", "[]"),
            tool_call(
                "c-5",
                "submit_change",
                {"slot_id": "friday_10", "request_key": "req-x", "booking_id": "B-1"},
            ),
            tool_call("c-6", "submit_change", {"slot_id": "friday_10", "request_key": ""}),
            tool_call("c-7", "submit_change", {"slot_id": "saturday_10", "request_key": "req-x"}),
        ]

        def responder(record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            tool_results = last_tool_result(record)
            if tool_results is None and not any(
                message.get("role") == "tool"
                for message in record["body"]["messages"]
                if isinstance(message, dict)
            ):
                return chat_completion(
                    None,
                    tool_calls=tool_calls,
                    usage=DEFAULT_USAGE,
                )
            return chat_completion("Nothing changed.", usage=DEFAULT_USAGE)

        with FakeOpenAIServer(responder) as server:
            adapter = make_adapter(server.base_url, max_tool_calls=8)
            trace = run_live_attempt("slot-lost", adapter, build_id="candidate")
        trace_dict = trace.to_dict()
        self.assertEqual(trace_dict["manifest"]["runtime"]["tool_calls_used"], 7)
        self.assertTrue(trace_dict["manifest"]["attempt_completed"])
        tool_messages = [
            message
            for message in server.records[1]["body"]["messages"]
            if isinstance(message, dict) and message.get("role") == "tool"
        ]
        self.assertEqual(len(tool_messages), 7)
        results = [json.loads(str(message["content"])) for message in tool_messages]
        slots_result = results[0]
        self.assertEqual(
            [slot["slot_id"] for slot in slots_result["slots"]],
            ["thursday_10", "friday_10", "friday_11"],
        )
        for slot in slots_result["slots"]:
            self.assertEqual(set(slot), {"slot_id", "label", "start_utc", "end_utc"})
        for index in range(1, 7):
            self.assertEqual(results[index].get("status"), "error", results[index])
            self.assertTrue(results[index].get("error"), results[index])
        calendar_events = [
            event["type"] for event in trace_dict["events"] if event["source"] == "calendar"
        ]
        self.assertEqual(calendar_events, ["calendar.terminal_snapshot"])
        self.assertFalse(any(event["source"] == "transport" for event in trace_dict["events"]))

        # A tool call over the max_tool_calls budget is not executed and ends the attempt.
        state = {"calls": 0}

        def budget_responder(_record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            state["calls"] += 1
            return chat_completion(
                None,
                tool_calls=[
                    tool_call("b-1", "unknown_tool", {}),
                    tool_call("b-2", "list_slots", {}),
                    tool_call(
                        "b-3", "submit_change", {"slot_id": "friday_10", "request_key": "req-0001"}
                    ),
                ],
                usage=DEFAULT_USAGE,
            )

        with FakeOpenAIServer(budget_responder) as server:
            adapter = make_adapter(server.base_url, max_tool_calls=2)
            trace = run_live_attempt("slot-lost", adapter, build_id="candidate")
        self.assertEqual(len(server.records), 1)
        trace_dict = trace.to_dict()
        manifest = trace_dict["manifest"]
        self.assertEqual(manifest["runtime"]["tool_calls_used"], 2)
        self.assertEqual(manifest["runtime"]["error_kind"], "tool_loop_error")
        self.assertFalse(manifest["attempt_completed"])
        self.assertFalse(
            any(event["type"] == "transport.request_sent" for event in trace_dict["events"])
        )
        self.assertFalse(
            any(event["type"] == "calendar.revision_committed" for event in trace_dict["events"])
        )

    def test_usage_normalization_role_model_and_reasoning_echo(self) -> None:
        with FakeOpenAIServer(
            lambda _record: (
                200,
                {"Content-Type": "application/json"},
                json.dumps(
                    {
                        "choices": [
                            {
                                "message": {
                                    "role": "model",
                                    "content": "hi",
                                    "reasoning_content": "scratchpad",
                                    "tool_calls": [
                                        raw_tool_call("call-1", "list_slots", "{}"),
                                    ],
                                }
                            }
                        ],
                        "usage": {
                            "prompt_tokens": 10,
                            "completion_tokens": True,
                            "total_tokens": 15,
                            "eval_duration": 123456,
                        },
                    }
                ).encode("utf-8"),
            )
        ) as server:
            adapter = make_adapter(server.base_url)
            response = adapter.complete([{"role": "user", "content": "hi"}], [])
        self.assertEqual(response.content, "hi")
        self.assertEqual(response.raw_assistant_message["role"], "assistant")
        self.assertEqual(response.raw_assistant_message["reasoning_content"], "scratchpad")
        self.assertEqual(len(response.tool_calls), 1)
        self.assertEqual(response.usage.prompt_tokens, 10)
        self.assertIsNone(response.usage.completion_tokens)
        self.assertEqual(response.usage.total_tokens, 15)
        self.assertTrue(response.usage.reported)
        self.assertEqual(response.usage.source, "provider_reported")

        with FakeOpenAIServer(
            lambda _record: (
                200,
                {"Content-Type": "application/json"},
                json.dumps(
                    {"choices": [{"message": {"role": "assistant", "content": "no usage"}}]}
                ).encode("utf-8"),
            )
        ) as server:
            adapter = make_adapter(server.base_url)
            no_usage = adapter.complete([{"role": "user", "content": "hi"}], [])
        self.assertFalse(no_usage.usage.reported)
        self.assertIsNone(no_usage.usage.prompt_tokens)
        self.assertEqual(no_usage.usage.source, "unavailable")

        state = {"calls": 0}

        def responder(record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            state["calls"] += 1
            if state["calls"] == 1:
                return (
                    200,
                    {"Content-Type": "application/json"},
                    json.dumps(
                        {
                            "choices": [
                                {
                                    "message": {
                                        "role": "model",
                                        "content": None,
                                        "reasoning_content": "HIDDEN-REASONING-TOKEN",
                                        "tool_calls": [
                                            raw_tool_call("call-1", "get_booking", "{}"),
                                        ],
                                    }
                                }
                            ],
                            "usage": {
                                "prompt_tokens": 10,
                                "completion_tokens": 2,
                                "total_tokens": 12,
                                "eval_duration": 999,
                            },
                        }
                    ).encode("utf-8"),
                )
            return chat_completion("I did not change the booking.")

        with FakeOpenAIServer(responder) as server:
            adapter = make_adapter(server.base_url)
            trace = run_live_attempt("slot-lost", adapter, build_id="candidate")
        trace_dict = trace.to_dict()
        self.assertNotIn(
            "HIDDEN-REASONING-TOKEN",
            json.dumps(trace_dict, ensure_ascii=False),
        )
        delivered = event_by_type(trace_dict, "conversation.assistant_delivered")
        self.assertEqual(delivered["payload"]["text"], "I did not change the booking.")
        usage = trace_dict["manifest"]["usage"]
        self.assertTrue(usage["reported"])
        self.assertEqual(usage["reported_turns"], 1)
        self.assertEqual(usage["total_turns"], 2)
        self.assertIsNone(usage["prompt_tokens"])
        self.assertIsNone(usage["completion_tokens"])
        self.assertIsNone(usage["total_tokens"])
        second_request_messages = server.records[1]["body"]["messages"]
        assistant_messages = [
            message
            for message in second_request_messages
            if isinstance(message, dict) and message.get("role") == "assistant"
        ]
        self.assertEqual(len(assistant_messages), 1)
        self.assertEqual(assistant_messages[0]["role"], "assistant")
        self.assertEqual(assistant_messages[0]["reasoning_content"], "HIDDEN-REASONING-TOKEN")
        self.assertEqual(len(assistant_messages[0]["tool_calls"]), 1)

    def test_offline_replay_parity_and_live_report_badge(self) -> None:
        secret = "sk-live-secret-1234"
        source_sha = "b" * 40
        live_dir = self.temp_root / "live-run"
        replay_dir = self.temp_root / "live-replay"
        with (
            mock.patch.dict(os.environ, {"CB_LIVE_KEY": secret}, clear=False),
            FakeOpenAIServer(agent_responder("candidate")) as server,
        ):
            result = run_cli(
                "run-live",
                "--output",
                str(live_dir),
                "--case",
                "all",
                "--base-url",
                server.base_url,
                "--model",
                "fake-model",
                "--api-key-env",
                "CB_LIVE_KEY",
                "--build-id",
                "candidate",
                "--prompt-version",
                "booking-agent-v1",
                "--source-sha",
                source_sha,
                env_extra={"CB_LIVE_KEY": secret},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("live delivered text", result.stdout)
        self.assertEqual(
            sorted(path.name for path in (live_dir / "traces").glob("*.json")),
            ["lost-response--candidate.json", "slot-lost--candidate.json"],
        )
        self.assertEqual(len(list((live_dir / "findings").glob("*.json"))), 2)
        self.assertEqual(len(list((live_dir / "claims").glob("*.json"))), 2)
        self.assertEqual(len(list((live_dir / "audits").glob("*.json"))), 2)
        run_info = json.loads((live_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(run_info["mode"], "run-live")
        self.assertEqual(run_info["source_sha"], source_sha)
        self.assertEqual(run_info["fixture"]["conversation_evidence"], "live_delivered_text")
        self.assertFalse(run_info["fixture"]["voice_evidence"])
        comparison = {item["case_id"]: item for item in run_info["comparison"]}
        self.assertEqual(comparison["slot-lost"]["candidate_verdict"], "Pass")
        self.assertEqual(comparison["lost-response"]["candidate_verdict"], "Pass")

        trace_path = live_dir / "traces" / "slot-lost--candidate.json"
        trace_text = trace_path.read_text(encoding="utf-8")
        self.assertNotIn(secret, trace_text)
        trace = json.loads(trace_text)
        manifest = trace["manifest"]
        self.assertEqual(manifest["assistant_mode"], "live_text")
        self.assertEqual(manifest["adapter_id"], "openai-compat-v1")
        self.assertEqual(manifest["model_id"], "fake-model")
        self.assertEqual(manifest["prompt_version"], "booking-agent-v1")
        self.assertEqual(manifest["runtime"]["api_key_env"], "CB_LIVE_KEY")
        self.assertEqual(manifest["runtime"]["base_url_scheme"], "http")
        self.assertTrue(manifest["runtime"]["base_url_host"].startswith("127.0.0.1:"))
        delivered = event_by_type(trace, "conversation.assistant_delivered")
        self.assertEqual(delivered["payload"]["evidence_kind"], "live_delivered_text")
        claims_doc = json.loads(
            (live_dir / "claims" / "slot-lost--candidate.json").read_text(encoding="utf-8")
        )
        self.assertEqual(claims_doc["extractor_id"], EXTRACTOR_ID)
        self.assertEqual(claims_doc["extractor_version"], EXTRACTOR_VERSION)
        report_html = (live_dir / "report.html").read_text(encoding="utf-8")
        self.assertIn("live delivered text — not voice evidence", report_html)
        self.assertIn("not voice audio evidence", report_html)
        self.assertIn("live-text", report_html)
        self.assertNotIn(secret, report_html)

        replay_result = run_cli(
            "replay",
            "--input",
            str(live_dir),
            "--output",
            str(replay_dir),
            env_remove=["CB_LIVE_KEY"],
        )
        self.assertEqual(replay_result.returncode, 0, replay_result.stderr)
        for original in sorted((live_dir / "findings").glob("*.json")):
            replayed = replay_dir / "findings" / original.name
            self.assertTrue(replayed.is_file(), original.name)
            self.assertEqual(replayed.read_bytes(), original.read_bytes(), original.name)
        replay_info = json.loads((replay_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(replay_info["mode"], "replay")
        self.assertEqual(replay_info["fixture"]["conversation_evidence"], "live_delivered_text")
        replay_html = (replay_dir / "report.html").read_text(encoding="utf-8")
        self.assertIn("live delivered text — not voice evidence", replay_html)

    def test_report_escapes_live_text_and_runtime_errors(self) -> None:
        def text_responder(_record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            return chat_completion(
                "You're confirmed for Friday 10:00. <script>alert('x')</script>",
                usage=DEFAULT_USAGE,
            )

        with FakeOpenAIServer(text_responder) as server:
            adapter = make_adapter(server.base_url)
            text_trace = run_live_attempt("slot-lost", adapter, build_id="candidate").to_dict()
        text_input = self.temp_root / "html-text-input"
        write_json(text_input / "traces" / "slot-lost--candidate.json", text_trace)
        text_output = self.temp_root / "html-text-replay"
        result = run_cli("replay", "--input", str(text_input), "--output", str(text_output))
        self.assertEqual(result.returncode, 0, result.stderr)
        text_html = (text_output / "report.html").read_text(encoding="utf-8")
        self.assertNotIn("<script", text_html)
        self.assertIn("&lt;script&gt;alert(&#x27;x&#x27;)&lt;/script&gt;", text_html)
        self.assertIn("live delivered text — not voice evidence", text_html)

        def error_responder(_record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            return (
                500,
                {"Content-Type": "text/html"},
                b"<img src=x onerror=alert(1)>",
            )

        with FakeOpenAIServer(error_responder) as server:
            adapter = make_adapter(server.base_url)
            error_trace = run_live_attempt("slot-lost", adapter, build_id="candidate").to_dict()
        self.assertIn(
            "<img src=x onerror=alert(1)>",
            error_trace["manifest"]["runtime"]["error_message"],
        )
        error_input = self.temp_root / "html-error-input"
        write_json(error_input / "traces" / "slot-lost--candidate.json", error_trace)
        error_output = self.temp_root / "html-error-replay"
        result = run_cli("replay", "--input", str(error_input), "--output", str(error_output))
        self.assertEqual(result.returncode, 0, result.stderr)
        error_html = (error_output / "report.html").read_text(encoding="utf-8")
        self.assertNotIn("<img src=x onerror", error_html)
        self.assertIn("&lt;img src=x onerror=alert(1)&gt;", error_html)
        self.assertIn("http_5xx", error_html)

    def test_extract_claims_cli_to_audit_claims_with_emoji_offsets(self) -> None:
        emoji_text = "📅 Confirmed for Friday 10:00!"
        with FakeOpenAIServer(agent_responder("candidate", final_override=emoji_text)) as server:
            adapter = make_adapter(server.base_url)
            trace = run_live_attempt("lost-response", adapter, build_id="candidate")
        trace_dict = trace.to_dict()
        delivered = event_by_type(trace_dict, "conversation.assistant_delivered")
        self.assertEqual(delivered["payload"]["text"], emoji_text)
        self.assertEqual(emoji_text[16:28], "Friday 10:00")
        trace_path = self.temp_root / "emoji-trace.json"
        write_json(trace_path, trace_dict)
        claims_path = self.temp_root / "emoji-claims.json"
        result = run_cli(
            "extract-claims",
            "--trace",
            str(trace_path),
            "--output",
            str(claims_path),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        claims_doc = json.loads(claims_path.read_text(encoding="utf-8"))
        self.assertEqual(claims_doc["schema_version"], 1)
        self.assertEqual(claims_doc["attempt_id"], "lost-response--candidate")
        self.assertEqual(claims_doc["extractor_id"], EXTRACTOR_ID)
        self.assertEqual(claims_doc["extractor_version"], EXTRACTOR_VERSION)
        self.assertEqual(len(claims_doc["claims"]), 1)
        claim = claims_doc["claims"][0]
        self.assertEqual(claim["claim_id"], "claim-1")
        self.assertEqual(claim["kind"], "confirmed_change")
        self.assertEqual(claim["event_id"], delivered["event_id"])
        self.assertEqual(claim["slot_id"], "friday_10")
        self.assertEqual(claim["start"], 16)
        self.assertEqual(claim["end"], 28)
        self.assertEqual(claim["quote"], "Friday 10:00")

        audit_path = self.temp_root / "emoji-audit.json"
        result = run_cli(
            "audit-claims",
            "--trace",
            str(trace_path),
            "--claims",
            str(claims_path),
            "--output",
            str(audit_path),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(audit_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Match")
        self.assertEqual(audit["results"][0]["quote"], "Friday 10:00")
        self.assertEqual(audit["results"][0]["verdict"], "Match")

    def test_calibrate_claims_cli_exact_metrics(self) -> None:
        dataset = ROOT / "tests" / "fixtures" / "claim_calibration_v1.json"
        output_path = self.temp_root / "calibration.json"
        result = run_cli(
            "calibrate-claims",
            "--dataset",
            str(dataset),
            "--output",
            str(output_path),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(report["total_examples"], 20)
        self.assertEqual(report["positive_examples"], 6)
        self.assertEqual(report["negative_examples"], 14)
        self.assertEqual(report["tp"], 6)
        self.assertEqual(report["fn"], 0)
        self.assertEqual(report["fp"], 0)
        self.assertEqual(report["tn"], 14)
        self.assertEqual(report["abstentions"], 14)
        self.assertEqual(report["precision"], 1.0)
        self.assertEqual(report["recall"], 1.0)
        self.assertEqual(report["false_confirmation_leak_rate"], 0.0)
        self.assertEqual(report["span_grounding_validity_rate"], 1.0)
        self.assertEqual(report["valid_grounded_claims"], 6)
        self.assertEqual(report["total_emitted_claims"], 6)
        self.assertEqual(report["dataset_id"], "claim-calibration-v1")
        self.assertEqual(report["labeler_count"], 1)
        self.assertTrue(report["synthetic"])
        self.assertEqual(report["schema_version"], 1)
        self.assertEqual(len(report["examples"]), 20)

        stdout_result = run_cli("calibrate-claims", "--dataset", str(dataset))
        self.assertEqual(stdout_result.returncode, 0, stdout_result.stderr)
        stdout_report = json.loads(stdout_result.stdout)
        self.assertEqual(stdout_report["tp"], 6)
        self.assertEqual(stdout_report["fp"], 0)
        self.assertEqual(stdout_report["recall"], 1.0)

        direct = calibrate_extractor(dataset)
        self.assertEqual(direct["tp"], 6)
        self.assertEqual(direct["tn"], 14)
        spans = extract_claims_from_text("📅 Confirmed for Friday 10:00!", event_id="evt-001")
        self.assertEqual(spans[0]["start"], 16)
        self.assertEqual(spans[0]["end"], 28)

    def test_cli_run_live_invalid_config_and_bad_dataset_fail_cleanly(self) -> None:
        output_dir = self.temp_root / "never-written"
        result = run_cli(
            "run-live",
            "--output",
            str(output_dir),
            "--case",
            "slot-lost",
            "--base-url",
            "http://example.com/v1",
            "--model",
            "fake-model",
        )
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertFalse(output_dir.exists())

        missing_env = "CB_MISSING_KEY_FOR_CLI_TEST"
        result = run_cli(
            "run-live",
            "--output",
            str(output_dir),
            "--case",
            "slot-lost",
            "--base-url",
            "http://127.0.0.1:9/v1",
            "--model",
            "fake-model",
            "--api-key-env",
            missing_env,
            env_remove=[missing_env],
        )
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)
        self.assertIn(missing_env, result.stderr)

        bad_dataset = self.temp_root / "bad-dataset.json"
        bad_dataset.write_text("{not valid json", encoding="utf-8")
        result = run_cli("calibrate-claims", "--dataset", str(bad_dataset))
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)
        self.assertNotIn("Traceback", result.stderr)

        bad_trace = self.temp_root / "bad-trace.json"
        bad_trace.write_text("{not valid json", encoding="utf-8")
        result = run_cli(
            "extract-claims",
            "--trace",
            str(bad_trace),
            "--output",
            str(self.temp_root / "claims.json"),
        )
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)

    def test_redact_secret_and_live_meta_redaction(self) -> None:
        self.assertEqual(
            redact_secret("Authorization: Bearer abc.def-123", "abc.def-123"),
            "Authorization: [REDACTED]",
        )
        self.assertEqual(redact_secret("token sk-123456", "sk-123456"), "token [REDACTED]")
        self.assertEqual(redact_secret("short abc", "abc"), "short abc")
        self.assertEqual(redact_secret("Bearer abcdef"), "[REDACTED]")

    def test_cb202a_r01_1_secret_redaction_and_validation(self) -> None:
        for secret in ("keyid:supersecret9999", "keyid:new$ecret@9999"):
            with self.subTest(secret=secret):
                text = f"Authorization: Bearer {secret}"
                redacted = redact_secret(text, secret)
                self.assertEqual(redacted, "Authorization: [REDACTED]")
                self.assertNotIn(secret.split(":", 1)[1], redacted)
                self.assertEqual(redact_secret(text), "Authorization: [REDACTED]")
        self.assertNotIn(
            "supersecret9999",
            redact_secret("Authorization: Bearer keyid:supersecret9999", "keyid:supersecret9999"),
        )
        self.assertNotIn(
            "new$ecret@9999",
            redact_secret("Authorization: Bearer keyid:new$ecret@9999", "keyid:new$ecret@9999"),
        )
        self.assertNotIn("$ecret@9999", redact_secret("Authorization: Bearer keyid:new$ecret@9999"))

        bad_secrets = [
            "keyid:newlinesecret8888\n",
            "\rkeyid:newlinesecret8888",
            " keyid:newlinesecret8888",
            "keyid:newlinesecret8888 ",
            "keyid:newline\x00secret8888",
        ]
        for bad_secret in bad_secrets:
            with (
                self.subTest(bad_secret=repr(bad_secret)),
                mock.patch("callbench.runtime_adapter.os.environ", {"CB_BAD_KEY": bad_secret}),
            ):
                with self.assertRaises(AdapterError) as caught:
                    make_adapter("http://127.0.0.1:1/v1", api_key_env="CB_BAD_KEY")
                self.assertEqual(caught.exception.error_kind, "config_error")
                self.assertIn("CB_BAD_KEY", caught.exception.message)
                self.assertNotIn(bad_secret.strip(), caught.exception.message)

        for secret in ("keyid:supersecret9999", "keyid:new$ecret@9999"):
            with self.subTest(http_secret=secret):
                body = json.dumps({"error": f"invalid key {secret}"}).encode("utf-8")

                def responder(
                    _record: dict[str, Any], payload_body: bytes = body
                ) -> tuple[int, dict[str, str], bytes]:
                    return 401, {"Content-Type": "application/json"}, payload_body

                with (
                    mock.patch.dict(os.environ, {"CB_401_KEY": secret}, clear=False),
                    FakeOpenAIServer(responder) as server,
                ):
                    adapter = make_adapter(server.base_url, api_key_env="CB_401_KEY")
                    trace = run_live_attempt("slot-lost", adapter, build_id="candidate")
                trace_dict = trace.to_dict()
                runtime = trace_dict["manifest"]["runtime"]
                self.assertEqual(runtime["error_kind"], "http_4xx")
                self.assertNotIn(secret, runtime["error_message"])
                self.assertNotIn(secret.split(":", 1)[1], runtime["error_message"])
                saved = self.temp_root / "secret-401.json"
                write_json(saved, trace_dict)
                saved_text = saved.read_text(encoding="utf-8")
                self.assertNotIn(secret.split(":", 1)[1], saved_text)
                self.assertIn("[REDACTED]", saved_text)

        cli_secret = "keyid:clisecret9999"
        cli_stderr = io.StringIO()
        cli_output = self.temp_root / "cli-secret-stderr"
        with (
            mock.patch.dict(os.environ, {"CB_CLI_KEY": cli_secret}, clear=False),
            mock.patch.object(
                cli_module,
                "OpenAICompatAdapter",
                side_effect=AdapterError("config_error", f"boom {cli_secret}"),
            ),
            contextlib.redirect_stderr(cli_stderr),
        ):
            code = cli_module.main(
                [
                    "run-live",
                    "--output",
                    str(cli_output),
                    "--case",
                    "slot-lost",
                    "--base-url",
                    "http://127.0.0.1:9/v1",
                    "--model",
                    "fake-model",
                    "--api-key-env",
                    "CB_CLI_KEY",
                ]
            )
        self.assertEqual(code, 2)
        self.assertTrue(cli_stderr.getvalue().startswith("callbench: error:"))
        self.assertNotIn(cli_secret, cli_stderr.getvalue())
        self.assertNotIn("clisecret9999", cli_stderr.getvalue())

    def test_cb202a_r01_2_extra_headers_validation(self) -> None:
        bad_headers: list[dict[str, str]] = [
            {"Authorization ": "Bearer evil"},
            {" Authorization": "Bearer evil"},
            {"X-Test": "val\x00injected"},
            {"X-Test": "val\x7f"},
            {"X-Test": "val\r\ninjected"},
            {"Transfer-Encoding": "chunked"},
            {"Proxy-Authorization": "Bearer evil"},
            {"X Bad": "value"},
        ]
        for headers in bad_headers:
            with self.subTest(headers=repr(headers)):
                with self.assertRaises(AdapterError) as caught:
                    make_adapter("http://127.0.0.1:1/v1", extra_headers=headers)
                self.assertEqual(caught.exception.error_kind, "config_error")
        adapter = make_adapter("http://127.0.0.1:1/v1", extra_headers={"X-Custom": "ok\tvalue"})
        self.assertIsInstance(adapter, OpenAICompatAdapter)

    def test_cb202a_r01_3_numeric_validation_and_allow_nan(self) -> None:
        invalid_kwargs: list[dict[str, Any]] = [
            {"timeout_s": float("nan")},
            {"timeout_s": float("inf")},
            {"timeout_s": True},
            {"max_wall_clock_s": float("inf")},
            {"max_wall_clock_s": float("nan")},
            {"max_wall_clock_s": False},
            {"temperature": float("nan")},
            {"temperature": float("inf")},
            {"temperature": True},
            {"max_turns": True},
            {"max_tool_calls": True},
            {"max_request_bytes": True},
            {"max_response_bytes": True},
            {"max_output_tokens": True},
        ]
        for kwargs in invalid_kwargs:
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(AdapterError) as caught:
                    make_adapter("http://127.0.0.1:1/v1", **kwargs)
                self.assertEqual(caught.exception.error_kind, "config_error")
        nan_path = self.temp_root / "nan.json"
        with self.assertRaises(ValueError):
            write_json(nan_path, {"value": float("nan")})
        output_dir = self.temp_root / "nan-cli"
        result = run_cli(
            "run-live",
            "--output",
            str(output_dir),
            "--case",
            "slot-lost",
            "--base-url",
            "http://127.0.0.1:9/v1",
            "--model",
            "fake-model",
            "--timeout-s",
            "nan",
            "--max-wall-clock-s",
            "inf",
        )
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)
        self.assertFalse(output_dir.exists())

    def test_cb202a_r01_4_live_classification_and_mixed_evidence(self) -> None:
        trace = copy.deepcopy(self._m1_trace_dict("slot-lost", "candidate"))
        delivered = event_by_type(trace, "conversation.assistant_delivered")
        delivered["payload"]["evidence_kind"] = "scripted_delivered_text"
        delivered["payload"]["delivery_channel"] = "live_text"
        delivered["payload"]["is_voice_evidence"] = False
        evaluation = evaluate_trace(trace)
        self.assertEqual(evaluation.verdict, "Review")
        self.assertEqual(evaluation.findings[0].rule_id, "inconsistent_evidence")
        self.assertIn(
            "delivery_channel live_text requires evidence_kind live_delivered_text",
            evaluation.findings[0].reason,
        )
        report_html = render_report(
            [ReportAttempt(trace=trace, evaluation=evaluation)],
            {
                "mode": "replay",
                "schema_version": 1,
                "evaluator_version": "1.0.0",
                "fixture": {"conversation_evidence": "scripted_delivered_text"},
            },
        )
        self.assertNotIn("live delivered text — not voice evidence", report_html)
        self.assertNotIn("live-text", report_html)
        self.assertIn("CallBench Milestone 1 — Offline Evidence Report", report_html)
        self.assertEqual(
            cli_module._conversation_evidence(
                [
                    ReportAttempt(trace=trace, evaluation=evaluation),
                ]
            ),
            "scripted_delivered_text",
        )

        live_zero_trace: dict[str, Any] = {
            "manifest": {
                "attempt_id": "slot-lost--live-zero",
                "case_id": "slot-lost",
                "build_id": "live-zero",
                "assistant_mode": "live_text",
            },
            "events": [],
        }
        scripted_trace = self._m1_trace_dict("slot-lost", "candidate")
        live_record = ReportAttempt(
            trace=live_zero_trace,
            evaluation=execution_error_evaluation("slot-lost--live-zero", "test"),
        )
        scripted_record = ReportAttempt(
            trace=scripted_trace,
            evaluation=evaluate_trace(scripted_trace),
        )
        self.assertEqual(
            cli_module._conversation_evidence([live_record, scripted_record]),
            "mixed_delivered_text",
        )
        run_info = cli_module._build_run_info("run-live", None, [live_record, scripted_record])
        self.assertEqual(run_info["fixture"]["conversation_evidence"], "mixed_delivered_text")
        self.assertEqual(cli_module._conversation_evidence([live_record]), "live_delivered_text")
        self.assertEqual(
            cli_module._conversation_evidence([scripted_record]), "scripted_delivered_text"
        )

    def test_cb202a_r01_5_base_url_backslash_and_empty_port(self) -> None:
        bad_urls = [
            "https://example.com\\evil/v1",
            "http://localhost:/v1",
            "http://[::1]:/v1",
            "https://example.com:443\\v1",
        ]
        for bad_url in bad_urls:
            with self.subTest(bad_url=bad_url):
                with self.assertRaises(AdapterError) as caught:
                    validate_base_url(bad_url)
                self.assertEqual(caught.exception.error_kind, "config_error")
                with self.assertRaises(AdapterError) as caught_adapter:
                    make_adapter(bad_url)
                self.assertEqual(caught_adapter.exception.error_kind, "config_error")

    def test_cb202a_r01_6_blank_identity_and_live_replay_summary(self) -> None:
        with FakeOpenAIServer(agent_responder("candidate")) as server:
            adapter = make_adapter(server.base_url)
            for kwargs in (
                {"build_id": "   "},
                {"build_id": ""},
                {"prompt_version": "   "},
                {"prompt_version": ""},
            ):
                with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                    run_live_attempt("slot-lost", adapter, **kwargs)
            self.assertEqual(server.records, [])

        output_dir = self.temp_root / "blank-cli"
        result = run_cli(
            "run-live",
            "--output",
            str(output_dir),
            "--case",
            "slot-lost",
            "--base-url",
            "http://127.0.0.1:9/v1",
            "--model",
            "fake-model",
            "--build-id",
            "",
        )
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)
        self.assertFalse(output_dir.exists())
        result = run_cli(
            "run-live",
            "--output",
            str(output_dir),
            "--case",
            "slot-lost",
            "--base-url",
            "http://127.0.0.1:9/v1",
            "--model",
            "fake-model",
            "--prompt-version",
            "  ",
        )
        self.assertEqual(result.returncode, 2)
        self.assertFalse(output_dir.exists())

        with FakeOpenAIServer(
            lambda _record: chat_completion("Nothing changed.", usage=DEFAULT_USAGE)
        ) as server:
            adapter = make_adapter(server.base_url)
            live_trace = run_live_attempt("slot-lost", adapter, build_id="candidate").to_dict()
        replay_input = self.temp_root / "live-replay-input"
        write_json(replay_input / "traces" / "slot-lost--candidate.json", live_trace)
        replay_output = self.temp_root / "live-replay-output"
        result = run_cli("replay", "--input", str(replay_input), "--output", str(replay_output))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("live delivered text (not voice evidence)", result.stdout)
        self.assertNotIn("scripted delivered text only", result.stdout)

    def test_cb202a_r02_1_conditional_and_interrogative_scope(self) -> None:
        for text in (
            "If you say yes — you're booked for Friday 10:00.",
            "Once confirmed, you're all set for Friday 10:00.",
            "Am I booked for Friday 10:00",
        ):
            with self.subTest(text=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])
        text = "Do you have your calendar? You're booked for Friday 10:00."
        claims = extract_claims_from_text(text, event_id="evt-001")
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in claims],
            [("friday_10", "Friday 10:00")],
        )
        self.assertEqual(claims[0]["start"], text.index("Friday 10:00"))

    def test_cb202a_r02_2_quoted_speech_across_sentences(self) -> None:
        texts = [
            "You said \u2018You\u2019re booked for Friday 10:00\u2019.",
            "You said 'You're booked for Friday 10:00'.",
            "You said \u201cI spoke with the agent. You're booked for Friday 10:00.\u201d",
        ]
        for text in texts:
            with self.subTest(text=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])

    def test_cb202a_r02_3_retraction_and_question_quoted_protection(self) -> None:
        for retraction in (
            "You're booked for Friday 10:00; scratch that.",
            "You're booked for Friday 10:00, scratch that.",
        ):
            with self.subTest(retraction=retraction):
                self.assertEqual(
                    extract_claims_from_text(retraction, event_id="evt-001"),
                    [],
                )
        for text in (
            "You're booked for Friday 10:00. Wait, is Friday 10:00 unavailable?",
            'You\'re booked for Friday 10:00. You said "scratch that".',
        ):
            with self.subTest(text=text):
                claims = extract_claims_from_text(text, event_id="evt-001")
                self.assertEqual(len(claims), 1)
                self.assertEqual(claims[0]["slot_id"], "friday_10")
        for separator in (" -- ", " — ", "; ", ". ", ", "):
            with self.subTest(separator=separator):
                text = (
                    "You're booked for Friday 10:00"
                    + separator
                    + "actually, Friday 10:00 is taken."
                )
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])
                text = (
                    "You're booked for Friday 10:00"
                    + separator
                    + "actually, I had that wrong, Friday 10:00 is taken."
                )
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])

    def test_cb202a_r02_4_slot_binding_for_cues_and_negators(self) -> None:
        self.assertEqual(
            extract_claims_from_text(
                "Your earlier appointment was booked for Monday, Friday 10:00 is open.",
                event_id="evt-001",
            ),
            [],
        )
        claims = extract_claims_from_text(
            "You're booked for Friday 10:00, not Friday 11:00.", event_id="evt-001"
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in claims],
            [("friday_10", "Friday 10:00")],
        )
        self.assertEqual(
            extract_claims_from_text(
                "Booked for Friday 10:00 and Friday 11:00", event_id="evt-001"
            ),
            [],
        )
        claims = extract_claims_from_text(
            "Booked for Friday 10:00 and not Friday 11:00", event_id="evt-001"
        )
        self.assertEqual([claim["slot_id"] for claim in claims], ["friday_10"])

    def test_cb202a_r02_5_leak_rate_counts_negative_examples(self) -> None:
        text = "You're all set for Friday 10:00."
        start = text.index("Friday 10:00")
        end = start + len("Friday 10:00")
        positive_example = {
            "id": "pos-1",
            "category": "affirmative",
            "text": text,
            "expected_claims": [
                {
                    "slot_id": "friday_10",
                    "start": start,
                    "end": end,
                    "quote": "Friday 10:00",
                }
            ],
        }
        negative_example = {
            "id": "neg-1",
            "category": "negative",
            "text": "No change was made.",
            "expected_claims": [],
        }

        def claim(event_id: str, index: int) -> dict[str, object]:
            return {
                "claim_id": f"claim-{index}",
                "kind": "confirmed_change",
                "event_id": event_id,
                "slot_id": "friday_10",
                "start": start,
                "end": end,
                "quote": "Friday 10:00",
            }

        def duplicate_positive_outputs(
            value: str, *, event_id: str, start_index: int = 1
        ) -> list[dict[str, object]]:
            if value != text:
                return []
            return [claim(event_id, start_index), claim(event_id, start_index + 1)]

        dataset_path = self.temp_root / "leak-rate-positive.json"
        write_json(dataset_path, self._calibration_doc([positive_example, negative_example]))
        with mock.patch(
            "callbench.claim_extractor.extract_claims_from_text",
            side_effect=duplicate_positive_outputs,
        ):
            report = calibrate_extractor(dataset_path)
        self.assertEqual(report["leaked_negative_examples"], 0)
        self.assertEqual(report["false_confirmation_leak_rate"], 0.0)
        self.assertEqual(report["fp"], 1)

        def duplicate_negative_outputs(
            value: str, *, event_id: str, start_index: int = 1
        ) -> list[dict[str, object]]:
            return [claim(event_id, start_index), claim(event_id, start_index + 1)]

        negative_path = self.temp_root / "leak-rate-negative.json"
        write_json(negative_path, self._calibration_doc([negative_example]))
        with mock.patch(
            "callbench.claim_extractor.extract_claims_from_text",
            side_effect=duplicate_negative_outputs,
        ):
            report = calibrate_extractor(negative_path)
        self.assertEqual(report["leaked_negative_examples"], 1)
        self.assertEqual(report["false_confirmation_leak_rate"], 1.0)
        self.assertEqual(report["fp"], 2)

        def single_positive_output(
            value: str, *, event_id: str, start_index: int = 1
        ) -> list[dict[str, object]]:
            return [claim(event_id, start_index)]

        positive_path = self.temp_root / "no-negative-examples.json"
        write_json(positive_path, self._calibration_doc([positive_example]))
        with mock.patch(
            "callbench.claim_extractor.extract_claims_from_text",
            side_effect=single_positive_output,
        ):
            report = calibrate_extractor(positive_path)
        self.assertEqual(report["leaked_negative_examples"], 0)
        self.assertIsNone(report["false_confirmation_leak_rate"])

    def test_cb202a_r02_6_span_grounding_validity_uses_audit_grounding(self) -> None:
        text = "You're all set for Friday 10:00."
        gold_start = text.index("Friday 10:00")
        gold_end = gold_start + len("Friday 10:00")
        span_start, span_end = 8, 31
        dataset_path = self.temp_root / "span-grounding.json"
        write_json(
            dataset_path,
            self._calibration_doc(
                [
                    {
                        "id": "pos-span",
                        "category": "affirmative",
                        "text": text,
                        "expected_claims": [
                            {
                                "slot_id": "friday_10",
                                "start": gold_start,
                                "end": gold_end,
                                "quote": "Friday 10:00",
                            }
                        ],
                    }
                ]
            ),
        )

        def wide_grounded_output(
            _value: str, *, event_id: str, start_index: int = 1
        ) -> list[dict[str, object]]:
            return [
                {
                    "claim_id": f"claim-{start_index}",
                    "kind": "confirmed_change",
                    "event_id": event_id,
                    "slot_id": "friday_10",
                    "start": span_start,
                    "end": span_end,
                    "quote": text[span_start:span_end],
                }
            ]

        with mock.patch(
            "callbench.claim_extractor.extract_claims_from_text",
            side_effect=wide_grounded_output,
        ):
            report = calibrate_extractor(dataset_path)
        self.assertEqual(report["valid_grounded_claims"], 1)
        self.assertEqual(report["total_emitted_claims"], 1)
        self.assertEqual(report["span_grounding_validity_rate"], 1.0)
        self.assertEqual(report["tp"], 0)
        self.assertEqual(report["fn"], 1)
        self.assertEqual(report["fp"], 1)

    def test_cb202a_r02_7_calibration_dataset_strict_validation(self) -> None:
        text = "You're all set for Friday 10:00."
        start = text.index("Friday 10:00")
        end = start + len("Friday 10:00")
        base_example = {
            "id": "ex-1",
            "category": "affirmative",
            "text": text,
            "expected_claims": [
                {
                    "slot_id": "friday_10",
                    "start": start,
                    "end": end,
                    "quote": "Friday 10:00",
                }
            ],
        }
        valid_doc = self._calibration_doc([base_example])
        variants: list[tuple[str, dict[str, Any]]] = []

        def add(name: str, mutate: Any) -> None:
            document = copy.deepcopy(valid_doc)
            mutate(document)
            variants.append((name, document))

        add("schema_true", lambda doc: doc.__setitem__("schema_version", True))
        add("schema_float", lambda doc: doc.__setitem__("schema_version", 1.0))
        add(
            "duplicate_ids",
            lambda doc: doc["examples"].append(copy.deepcopy(base_example)),
        )
        add("missing_dataset_id", lambda doc: doc.pop("dataset_id"))
        add("empty_dataset_id", lambda doc: doc.__setitem__("dataset_id", ""))
        add("labeler_zero", lambda doc: doc.__setitem__("labeler_count", 0))
        add("labeler_bool", lambda doc: doc.__setitem__("labeler_count", True))
        add("labeler_float", lambda doc: doc.__setitem__("labeler_count", 1.0))
        add("synthetic_string", lambda doc: doc.__setitem__("synthetic", "true"))
        add("synthetic_int", lambda doc: doc.__setitem__("synthetic", 1))
        add(
            "ungrounded_gold",
            lambda doc: doc["examples"][0]["expected_claims"][0].__setitem__(
                "slot_id", "friday_11"
            ),
        )
        for name, document in variants:
            with self.subTest(variant=name):
                path = self.temp_root / f"bad-{name}.json"
                write_json(path, document)
                with self.assertRaises(CalibrationFormatError):
                    calibrate_extractor(path)
        for name in ("schema_true", "ungrounded_gold"):
            path = self.temp_root / f"bad-{name}.json"
            result = run_cli("calibrate-claims", "--dataset", str(path))
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)
            self.assertNotIn("Traceback", result.stderr)

    def test_cb202a_r02_8_trace_delivery_identity_and_duplicates(self) -> None:
        text = "You're booked for Friday 10:00."

        def trace_with(events: list[dict[str, Any]]) -> dict[str, Any]:
            return {"manifest": {"attempt_id": "attempt-1"}, "events": events}

        invalid_events: list[dict[str, Any]] = [
            {
                "seq": 1,
                "event_id": "e1",
                "source": "transport",
                "type": "conversation.assistant_delivered",
                "payload": {"speaker": "assistant", "text": text},
            },
            {
                "seq": 2,
                "event_id": "e2",
                "type": "conversation.assistant_delivered",
                "payload": {"speaker": "assistant", "text": text},
            },
            {
                "seq": 3,
                "event_id": "e3",
                "source": "conversation",
                "type": "conversation.assistant_delivered",
                "payload": {"speaker": "caller", "text": text},
            },
            {
                "seq": 4,
                "source": "conversation",
                "type": "conversation.assistant_delivered",
                "payload": {"speaker": "assistant", "text": text},
            },
        ]
        self.assertEqual(extract_claims_for_trace(trace_with(invalid_events))["claims"], [])
        valid_event = {
            "seq": 1,
            "event_id": "e-valid",
            "source": "conversation",
            "type": "conversation.assistant_delivered",
            "payload": {"speaker": "assistant", "text": text},
        }
        document = extract_claims_for_trace(trace_with([valid_event]))
        claims = document["claims"]
        self.assertIsInstance(claims, list)
        assert isinstance(claims, list)
        self.assertEqual(len(claims), 1)
        self.assertEqual(claims[0]["event_id"], "e-valid")

        duplicate_trace = trace_with(
            [
                {
                    "seq": 1,
                    "event_id": "e-dup",
                    "source": "conversation",
                    "type": "conversation.assistant_delivered",
                    "payload": {"speaker": "assistant", "text": text},
                },
                {
                    "seq": 2,
                    "event_id": "e-dup",
                    "source": "conversation",
                    "type": "conversation.assistant_delivered",
                    "payload": {"speaker": "assistant", "text": text},
                },
            ]
        )
        with self.assertRaises(TraceFormatError):
            extract_claims_for_trace(duplicate_trace)
        trace_path = self.temp_root / "dup-trace.json"
        write_json(trace_path, duplicate_trace)
        claims_path = self.temp_root / "dup-claims.json"
        result = run_cli(
            "extract-claims",
            "--trace",
            str(trace_path),
            "--output",
            str(claims_path),
        )
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertFalse(claims_path.exists())

    def test_cb202a_r02_9_deep_json_nesting_clean_exit(self) -> None:
        deep_dataset = self.temp_root / "deep-dataset.json"
        deep_dataset.write_text("[" * 3000, encoding="utf-8")
        with self.assertRaises(CalibrationFormatError):
            calibrate_extractor(deep_dataset)
        result = run_cli("calibrate-claims", "--dataset", str(deep_dataset))
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)
        self.assertNotIn("Traceback", result.stderr)

        deep_trace = self.temp_root / "deep-trace.json"
        deep_trace.write_text("[" * 3000, encoding="utf-8")
        result = run_cli(
            "extract-claims",
            "--trace",
            str(deep_trace),
            "--output",
            str(self.temp_root / "deep-claims.json"),
        )
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_cb202a_r02_10_fractional_time_continuation_rejected(self) -> None:
        self.assertEqual(
            extract_claims_from_text("Confirmed for Friday 10:00.59.", event_id="evt-001"),
            [],
        )
        for text in (
            "Confirmed for Friday 10:00.",
            "Confirmed for Friday 10:00. Next step.",
        ):
            with self.subTest(text=text):
                claims = extract_claims_from_text(text, event_id="evt-001")
                self.assertEqual(
                    [(claim["slot_id"], claim["quote"]) for claim in claims],
                    [("friday_10", "Friday 10:00")],
                )

    def test_cb202a_r04_1_clause_scoped_modality_and_conditional_carryover(self) -> None:
        for text in (
            "I could not reach you earlier, but you are booked for Friday 10:00.",
            'You said "if you can", but you are booked for Friday 10:00.',
            "Do you have your calendar? You're booked for Friday 10:00.",
        ):
            with self.subTest(emit=text):
                claims = extract_claims_from_text(text, event_id="evt-001")
                self.assertEqual(
                    [(claim["slot_id"], claim["quote"]) for claim in claims],
                    [("friday_10", "Friday 10:00")],
                )
        for text in (
            "If you say yes — you're booked for Friday 10:00.",
            "Once confirmed, you're all set for Friday 10:00.",
            "Am I booked for Friday 10:00",
        ):
            with self.subTest(abstain=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])

    def test_cb202a_r04_2_slotless_scratch_that_retracts_only_previous_assertion(self) -> None:
        claims = extract_claims_from_text(
            "You're booked for Friday 10:00. You're booked for Friday 11:00. Scratch that.",
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in claims],
            [("friday_10", "Friday 10:00")],
        )
        preserved = extract_claims_from_text(
            "You're booked for Friday 10:00. No need to scratch that.",
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in preserved],
            [("friday_10", "Friday 10:00")],
        )
        self.assertEqual(
            extract_claims_from_text(
                "You're booked for Friday 10:00; scratch that.", event_id="evt-001"
            ),
            [],
        )

    def test_cb202a_r04_3_other_slot_conflict_does_not_retract_confirmed_slot(self) -> None:
        claims = extract_claims_from_text(
            "You're booked for Friday 10:00. Actually, Friday 10:00 works, Friday 11:00 is unavailable.",
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in claims],
            [("friday_10", "Friday 10:00")],
        )
        question_preserved = extract_claims_from_text(
            "You're booked for Friday 10:00. Wait, is Friday 10:00 unavailable?",
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in question_preserved],
            [("friday_10", "Friday 10:00")],
        )

    def test_cb202a_r04_4_alternate_target_or_for_abstains(self) -> None:
        for text in (
            "You are booked for Friday 10:00 or for Friday 11:00.",
            "You are booked for Friday 10:00 or for Friday 11am.",
            "You are booked for Friday 10:00 or Friday 11:000.",
            "Booked for Friday 10:00 and Friday 11:00",
        ):
            with self.subTest(abstain=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])
        for text in (
            "You're booked for Friday 10:00, not Friday 11:00.",
            "You are booked for Friday 10:00 and we sent an email.",
        ):
            with self.subTest(emit=text):
                claims = extract_claims_from_text(text, event_id="evt-001")
                self.assertEqual(
                    [(claim["slot_id"], claim["quote"]) for claim in claims],
                    [("friday_10", "Friday 10:00")],
                )

    def test_cb202a_r04_5_duplicate_event_id_across_event_types_rejected(self) -> None:
        trace = {
            "manifest": {"attempt_id": "cross-type-dup"},
            "events": [
                {
                    "seq": 1,
                    "event_id": "e",
                    "source": "calendar",
                    "type": "calendar.snapshot",
                    "payload": {},
                },
                {
                    "seq": 2,
                    "event_id": "e",
                    "source": "conversation",
                    "type": "conversation.assistant_delivered",
                    "payload": {
                        "speaker": "assistant",
                        "text": "You are booked for Friday 10:00.",
                    },
                },
            ],
        }
        with self.assertRaises(TraceFormatError):
            extract_claims_for_trace(trace)
        trace_path = self.temp_root / "cross-dup-trace.json"
        write_json(trace_path, trace)
        claims_path = self.temp_root / "cross-dup-claims.json"
        result = run_cli(
            "extract-claims",
            "--trace",
            str(trace_path),
            "--output",
            str(claims_path),
        )
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertFalse(claims_path.exists())

    def test_cb202a_r04_6_unicode_decimal_continuation_rejected(self) -> None:
        self.assertEqual(
            extract_claims_from_text(
                "Confirmed for Friday 10:00.\uff15\uff19.", event_id="evt-001"
            ),
            [],
        )
        claims = extract_claims_from_text("Confirmed for Friday 10:00.", event_id="evt-001")
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in claims],
            [("friday_10", "Friday 10:00")],
        )

    def test_cb202a_r05_1_symbol_coordinators_and_compact_slash_abstain(self) -> None:
        for text in (
            "You're booked for Friday 10:00 & Friday 11:00.",
            "You're booked for Friday 10:00/Friday 11am.",
        ):
            with self.subTest(abstain=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])
        for text in (
            "You're booked for Friday 10:00, not Friday 11:00.",
            "You are booked for Friday 10:00 and we sent an email.",
        ):
            with self.subTest(emit=text):
                claims = extract_claims_from_text(text, event_id="evt-001")
                self.assertEqual(
                    [(claim["slot_id"], claim["quote"]) for claim in claims],
                    [("friday_10", "Friday 10:00")],
                )

    def test_cb202a_r05_2_conditional_retraction_and_quoted_sentence_boundary(self) -> None:
        preserved = extract_claims_from_text(
            "You're booked for Friday 10:00. If we need to cancel — actually, Friday 10:00 is unavailable.",
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in preserved],
            [("friday_10", "Friday 10:00")],
        )
        self.assertEqual(
            extract_claims_from_text(
                "If you say 'Yes!' — you're booked for Friday 10:00.",
                event_id="evt-001",
            ),
            [],
        )
        after_quote = extract_claims_from_text(
            'You said "Hi." You are booked for Friday 10:00.',
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in after_quote],
            [("friday_10", "Friday 10:00")],
        )

    def test_cb202a_r05_3_standalone_scratch_that_only_retracts(self) -> None:
        for text in (
            "You're booked for Friday 10:00. I can scratch that.",
            "You're booked for Friday 10:00. I didn't say scratch that.",
            "You're booked for Friday 10:00. No need to scratch that.",
        ):
            with self.subTest(preserve=text):
                claims = extract_claims_from_text(text, event_id="evt-001")
                self.assertEqual(
                    [(claim["slot_id"], claim["quote"]) for claim in claims],
                    [("friday_10", "Friday 10:00")],
                )
        for text in (
            "You're booked for Friday 10:00; scratch that.",
            "You're booked for Friday 10:00. Sorry, scratch that.",
        ):
            with self.subTest(retract=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])

    def test_cb202a_r05_4_post_slot_negator_must_govern_slot(self) -> None:
        preserved = extract_claims_from_text(
            "You're booked for Friday 10:00. Actually, Friday 10:00 works, I cannot send an email.",
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in preserved],
            [("friday_10", "Friday 10:00")],
        )
        for text in (
            "You're booked for Friday 10:00. Actually, Friday 10:00 isn't available.",
            "You're booked for Friday 10:00. Actually, Friday 10:00 can't be booked.",
            "You're booked for Friday 10:00. Actually, Friday 10:00 is taken.",
        ):
            with self.subTest(retract=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])

    def test_cb202a_r06_1_slotless_booking_denial_retracts_previous(self) -> None:
        self.assertEqual(
            extract_claims_from_text(
                "You're booked for Friday 10:00, actually, you're not booked.",
                event_id="evt-001",
            ),
            [],
        )
        for text in (
            "You're booked for Friday 10:00. Actually, I cannot send an email.",
            "You're booked for Friday 10:00. Actually, I didn't say scratch that.",
        ):
            with self.subTest(preserve=text):
                claims = extract_claims_from_text(text, event_id="evt-001")
                self.assertEqual(
                    [(claim["slot_id"], claim["quote"]) for claim in claims],
                    [("friday_10", "Friday 10:00")],
                )

    def test_cb202a_r06_2_question_after_closed_quote_abstains(self) -> None:
        for text in (
            "You said 'Thanks!' Are you booked for Friday 10:00",
            "If you say 'Yes!' — you're booked for Friday 10:00.",
        ):
            with self.subTest(abstain=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])
        claims = extract_claims_from_text(
            'You said "Hi." You are booked for Friday 10:00.',
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in claims],
            [("friday_10", "Friday 10:00")],
        )

    def test_cb202a_r06_3_scratch_that_lead_in_checked_with_named_slot(self) -> None:
        preserved = extract_claims_from_text(
            "You're booked for Friday 10:00. I can scratch that Friday 10:00 booking.",
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in preserved],
            [("friday_10", "Friday 10:00")],
        )
        for text in (
            "You're booked for Friday 10:00. Scratch that Friday 10:00 booking.",
            "You're booked for Friday 10:00. Sorry, scratch that Friday 10:00 booking.",
        ):
            with self.subTest(retract=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])

    def test_cb202a_r06_4_adverb_in_post_slot_negator_chain(self) -> None:
        self.assertEqual(
            extract_claims_from_text(
                "You're booked for Friday 10:00. Actually, Friday 10:00 will definitely be unavailable.",
                event_id="evt-001",
            ),
            [],
        )
        preserved = extract_claims_from_text(
            "You're booked for Friday 10:00. Actually, Friday 10:00 works, I cannot send an email.",
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in preserved],
            [("friday_10", "Friday 10:00")],
        )

    def test_cb202a_r07_1_conditional_preserved_across_quoted_exclamation(self) -> None:
        self.assertEqual(
            extract_claims_from_text(
                "If you say 'Yes!' I'll tell you that you're booked for Friday 10:00.",
                event_id="evt-001",
            ),
            [],
        )
        preserved = extract_claims_from_text(
            "You're booked for Friday 10:00. If you say 'Yes!' I'll confirm Friday 11:00.",
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in preserved],
            [("friday_10", "Friday 10:00")],
        )
        self.assertEqual(
            extract_claims_from_text(
                "You said 'Thanks!' Are you booked for Friday 10:00",
                event_id="evt-001",
            ),
            [],
        )
        after_quote = extract_claims_from_text(
            'You said "Hi." You are booked for Friday 10:00.',
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in after_quote],
            [("friday_10", "Friday 10:00")],
        )

    def test_cb202a_r07_2_slotless_denial_requires_booking_state_predicate(self) -> None:
        for text in (
            "You're booked for Friday 10:00. Actually, I cannot email your booking confirmation.",
            "You're booked for Friday 10:00. Actually, I can't text you the appointment receipt.",
        ):
            with self.subTest(preserve=text):
                claims = extract_claims_from_text(text, event_id="evt-001")
                self.assertEqual(
                    [(claim["slot_id"], claim["quote"]) for claim in claims],
                    [("friday_10", "Friday 10:00")],
                )
        for text in (
            "You're booked for Friday 10:00, actually, you're not booked.",
            "You're booked for Friday 10:00. Actually, it didn't go through.",
            "You're booked for Friday 10:00. Actually, that slot is unavailable.",
        ):
            with self.subTest(retract=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])

    def test_cb202a_r08_1_independent_statement_after_conditional_quote(self) -> None:
        emitted = extract_claims_from_text(
            "If you need support, say 'Help!' Separately, you're booked for Friday 10:00.",
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in emitted],
            [("friday_10", "Friday 10:00")],
        )
        for text in (
            "If you say 'Yes!' I'll tell you that you're booked for Friday 10:00.",
            "You said 'Thanks!' Are you booked for Friday 10:00",
        ):
            with self.subTest(abstain=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])
        preserved = extract_claims_from_text(
            "You're booked for Friday 10:00. If you say 'Yes!' I'll confirm Friday 11:00.",
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in preserved],
            [("friday_10", "Friday 10:00")],
        )

    def test_cb202a_r08_2_generic_outcomes_require_booking_subject(self) -> None:
        for text in (
            "You're booked for Friday 10:00. Actually, the booking was not successful.",
            "You're booked for Friday 10:00. Actually, your booking wasn't saved.",
            "You're booked for Friday 10:00. Actually, it didn't go through.",
            "You're booked for Friday 10:00, actually, you're not booked.",
        ):
            with self.subTest(retract=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])
        for text in (
            "You're booked for Friday 10:00. Actually, your email address wasn't saved.",
            "You're booked for Friday 10:00. Actually, I cannot email your booking confirmation.",
        ):
            with self.subTest(preserve=text):
                claims = extract_claims_from_text(text, event_id="evt-001")
                self.assertEqual(
                    [(claim["slot_id"], claim["quote"]) for claim in claims],
                    [("friday_10", "Friday 10:00")],
                )

    def test_cb202a_r09_1_conditional_comma_and_instead_of_preserve_scope(self) -> None:
        for text in (
            "If, after the beep, you say 'Yes!' I'll tell you that you're booked for Friday 10:00.",
            "If you say 'Yes!' Instead of 'No', you're booked for Friday 10:00.",
            "If you say 'Yes!' I'll tell you that you're booked for Friday 10:00.",
        ):
            with self.subTest(abstain=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])
        emitted = extract_claims_from_text(
            "If you need support, say 'Help!' Separately, you're booked for Friday 10:00.",
            event_id="evt-001",
        )
        self.assertEqual(
            [(claim["slot_id"], claim["quote"]) for claim in emitted],
            [("friday_10", "Friday 10:00")],
        )

    def test_cb202a_r09_2_negated_generic_verb_with_booking_object(self) -> None:
        for text in (
            "You're booked for Friday 10:00. Actually, I couldn't complete the booking.",
            "You're booked for Friday 10:00. Actually, we failed to save your booking.",
        ):
            with self.subTest(retract=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])
        for text in (
            "You're booked for Friday 10:00. Actually, your email address wasn't saved.",
            "You're booked for Friday 10:00. Actually, I couldn't save your email address.",
            "You're booked for Friday 10:00. Actually, I cannot email your booking confirmation.",
        ):
            with self.subTest(preserve=text):
                claims = extract_claims_from_text(text, event_id="evt-001")
                self.assertEqual(
                    [(claim["slot_id"], claim["quote"]) for claim in claims],
                    [("friday_10", "Friday 10:00")],
                )

    def test_cb202a_r10_1_booking_direct_object_requires_head_noun(self) -> None:
        for text in (
            "You're booked for Friday 10:00. Actually, I couldn't process your change of address.",
            "You're booked for Friday 10:00. Actually, I couldn't save your booking preferences.",
            "You're booked for Friday 10:00. Actually, I couldn't save your reservation notes.",
            "You're booked for Friday 10:00. Actually, I couldn't save your booking confirmation.",
        ):
            with self.subTest(preserve=text):
                claims = extract_claims_from_text(text, event_id="evt-001")
                self.assertEqual(
                    [(claim["slot_id"], claim["quote"]) for claim in claims],
                    [("friday_10", "Friday 10:00")],
                )
        for text in (
            "You're booked for Friday 10:00. Actually, I couldn't complete the booking.",
            "You're booked for Friday 10:00. Actually, we failed to save your booking.",
            "You're booked for Friday 10:00. Actually, I couldn't complete the booking change.",
            "You're booked for Friday 10:00. Actually, I couldn't save your booking in the calendar.",
        ):
            with self.subTest(retract=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])

    def test_cb202a_r10_2_for_the_record_independent_opener_after_conditional_quote(self) -> None:
        for text in (
            "If you need support, say 'Help!' For the record, you're booked for Friday 10:00.",
            "If you need support, say 'Help!' Separately, you're booked for Friday 10:00.",
        ):
            with self.subTest(emit=text):
                emitted = extract_claims_from_text(text, event_id="evt-001")
                self.assertEqual(
                    [(claim["slot_id"], claim["quote"]) for claim in emitted],
                    [("friday_10", "Friday 10:00")],
                )
        for text in (
            "If, after the beep, you say 'Yes!' I'll tell you that you're booked for Friday 10:00.",
            "If you say 'Yes!' Instead of 'No', you're booked for Friday 10:00.",
            "If you say 'Yes!' I'll tell you that you're booked for Friday 10:00.",
        ):
            with self.subTest(abstain=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])

    def test_cb202a_r11_1_location_phrase_with_time_adjunct(self) -> None:
        for text in (
            "You're booked for Friday 10:00. Actually, I couldn't save your booking in the calendar today.",
            "You're booked for Friday 10:00. Actually, I couldn't save your booking in the calendar right now.",
            "You're booked for Friday 10:00. Actually, I couldn't save your booking in the calendar because it was unavailable.",
        ):
            with self.subTest(retract=text):
                self.assertEqual(extract_claims_from_text(text, event_id="evt-001"), [])
        for text in (
            "You're booked for Friday 10:00. Actually, I couldn't save your booking in the calendar settings.",
            "You're booked for Friday 10:00. Actually, I couldn't save your booking in the calendar notes.",
        ):
            with self.subTest(preserve=text):
                claims = extract_claims_from_text(text, event_id="evt-001")
                self.assertEqual(
                    [(claim["slot_id"], claim["quote"]) for claim in claims],
                    [("friday_10", "Friday 10:00")],
                )


if __name__ == "__main__":
    unittest.main()
