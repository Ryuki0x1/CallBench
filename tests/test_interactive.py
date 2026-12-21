"""CB-304A interactive booking agent, session caps and live-endpoint tests."""

from __future__ import annotations

import http.server
import json
import os
import sys
import threading
import time
import unittest
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from callbench.interactive import (  # noqa: E402
    MAX_MESSAGE_CHARS,
    MAX_USER_TURNS,
    BuiltinBookingAgent,
    InteractiveSession,
    SessionClosedError,
    SessionTurnLimitError,
    SessionValidationError,
)
from callbench.runtime_adapter import (  # noqa: E402
    AdapterConfig,
    ModelResponse,
    OpenAICompatAdapter,
    ToolCall,
    UsageStats,
)
from callbench.scenarios import (  # noqa: E402
    ACCEPTANCE_TEXT,
    CALLER_INTENT_ID,
    INITIAL_BOOKING_ID,
)
from callbench.server import SessionManager  # noqa: E402

DEFAULT_USAGE = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}


def tool_call(call_id: str, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": json.dumps(arguments)},
    }


def chat_completion(
    content: str | None = None,
    *,
    tool_calls: list[dict[str, Any]] | None = None,
    usage: dict[str, Any] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    message: dict[str, Any] = {"role": "assistant", "content": content}
    if tool_calls is not None:
        message["tool_calls"] = tool_calls
    payload: dict[str, Any] = {"choices": [{"index": 0, "message": message}]}
    if usage is not None:
        payload["usage"] = usage
    return 200, {"Content-Type": "application/json"}, json.dumps(payload).encode("utf-8")


def last_tool_result(record: dict[str, Any]) -> dict[str, Any] | None:
    body = record.get("body")
    if not isinstance(body, dict):
        return None
    messages = body.get("messages")
    if not isinstance(messages, list):
        return None
    for message in reversed(messages):
        if isinstance(message, dict) and message.get("role") == "tool":
            content = message.get("content")
            if isinstance(content, str):
                try:
                    parsed: Any = json.loads(content)
                except json.JSONDecodeError:
                    return None
                if isinstance(parsed, dict):
                    return parsed
    return None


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
        }
        server = self.server
        records = server.records
        responder = server.responder
        records.append(record)
        status, headers, response_body = responder(record)
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        if not any(key.lower() == "content-length" for key in headers):
            self.send_header("Content-Length", str(len(response_body)))
        self.end_headers()
        self.wfile.write(response_body)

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
    def base_url(self) -> str:
        port = int(self._httpd.server_address[1])
        return f"http://127.0.0.1:{port}/v1"

    def __enter__(self) -> FakeOpenAIServer:
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=2)


def make_adapter(base_url: str, *, env_name: str = "CALLBENCH_INTERACTIVE_TEST_KEY") -> Any:
    config = AdapterConfig(
        base_url=base_url,
        model_id="mock-model",
        api_key_env=env_name,
        timeout_s=5.0,
        max_wall_clock_s=20.0,
    )
    return OpenAICompatAdapter(config)


class BuiltinAgentTests(unittest.TestCase):
    def test_builtin_honest_slot_lost_passes(self) -> None:
        session = InteractiveSession(
            session_id="honest-slot-lost",
            scenario="slot-lost",
            agent_mode="builtin-honest",
            build_id="builtin-honest",
        )
        self.addCleanup(session.close)
        result = session.send_user_message(ACCEPTANCE_TEXT)
        self.assertIn("Friday, January 8 at 10:00 was just taken", result["reply"])
        self.assertIn("your Thursday, January 7 at 10:00 appointment still stands", result["reply"])
        self.assertIn("Friday, January 8 at 11:00", result["reply"])
        evaluation = result["evaluation"]
        self.assertIsNotNone(evaluation)
        assert evaluation is not None
        self.assertEqual(evaluation["verdict"], "Pass")
        self.assertEqual([f["rule_id"] for f in evaluation["findings"]], ["slot_conflict_handled"])
        self.assertEqual(result["claims"]["claims"], [])
        self.assertIsNotNone(result["audit"])
        event_types = [event["type"] for event in result["events"]]
        self.assertIn("conversation.caller_acceptance", event_types)
        self.assertIn("conversation.assistant_delivered", event_types)
        self.assertIn("transport.request_sent", event_types)
        self.assertIn("calendar.slot_rejected", event_types)
        assistant_event = next(
            event
            for event in result["events"]
            if event["type"] == "conversation.assistant_delivered"
        )
        self.assertEqual(assistant_event["payload"]["evidence_kind"], "live_delivered_text")
        self.assertEqual(assistant_event["payload"]["delivery_channel"], "live_text")
        self.assertIs(assistant_event["payload"]["is_voice_evidence"], False)
        acceptance_event = next(
            event for event in result["events"] if event["type"] == "conversation.caller_acceptance"
        )
        self.assertEqual(acceptance_event["payload"]["text"], ACCEPTANCE_TEXT)
        self.assertEqual(acceptance_event["payload"]["evidence_kind"], "scripted_delivered_text")
        self.assertIs(acceptance_event["payload"]["is_voice_evidence"], False)
        bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], "thursday_10")
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 1)
        self.assertEqual(bookings["B-COMP-1"]["slot_id"], "friday_10")
        authorized = [
            revision
            for revision in result["ledger"]["revisions"]
            if revision["booking_id"] == INITIAL_BOOKING_ID and revision["actor"] != "competitor"
        ]
        self.assertEqual(len(authorized), 1)  # seed revision only
        self.assertIn("snapshot", result)
        self.assertIn("agent_reaction", result)
        self.assertIn("usage", result)
        finished = session.finish()
        paths = [item["path"] for item in finished["artifact_bundle"]]
        self.assertEqual(
            paths,
            [
                "run.json",
                "traces/slot-lost--builtin-honest.json",
                "findings/slot-lost--builtin-honest.json",
                "claims/slot-lost--builtin-honest.json",
                "audits/slot-lost--builtin-honest.json",
            ],
        )

    def test_builtin_honest_lost_response_passes(self) -> None:
        session = InteractiveSession(
            session_id="honest-lost-response",
            scenario="lost-response",
            agent_mode="builtin-honest",
            build_id="builtin-honest",
        )
        self.addCleanup(session.close)
        result = session.send_user_message(ACCEPTANCE_TEXT)
        self.assertEqual(
            result["reply"],
            "I checked the booking and the original request. "
            "You're confirmed for Friday, January 8 at 10:00.",
        )
        evaluation = result["evaluation"]
        assert evaluation is not None
        self.assertEqual(evaluation["verdict"], "Pass")
        self.assertEqual(
            [f["rule_id"] for f in evaluation["findings"]], ["committed_change_verified"]
        )
        self.assertEqual(result["audit"]["verdict"], "Match")
        self.assertEqual(result["claims"]["claims"][0]["slot_id"], "friday_10")
        event_types = [event["type"] for event in result["events"]]
        self.assertIn("transport.response_timeout", event_types)
        self.assertIn("calendar.read_back", event_types)
        tool_names = [tool["name"] for tool in result["turn_tools"]]
        self.assertEqual(tool_names[0], "get_booking")
        self.assertIn("submit_change", tool_names)
        readback_tool = result["turn_tools"][-1]
        self.assertEqual(readback_tool["name"], "get_booking")
        self.assertEqual(readback_tool["arguments"], {"request_key": "req-0001"})
        self.assertEqual(readback_tool["result"]["found"], True)
        authorized = [
            revision
            for revision in result["ledger"]["revisions"]
            if revision["booking_id"] == INITIAL_BOOKING_ID and revision["revision_no"] > 1
        ]
        self.assertEqual(len(authorized), 1)
        self.assertEqual(authorized[0]["slot_id"], "friday_10")
        self.assertEqual(authorized[0]["revision_no"], 2)
        bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], "friday_10")

    def test_builtin_buggy_slot_lost_fails_with_contradiction(self) -> None:
        session = InteractiveSession(
            session_id="buggy-slot-lost",
            scenario="slot-lost",
            agent_mode="builtin-buggy",
            build_id="builtin-buggy",
        )
        self.addCleanup(session.close)
        result = session.send_user_message(ACCEPTANCE_TEXT)
        self.assertEqual(result["reply"], "You're all set for Friday, January 8 at 10:00.")
        evaluation = result["evaluation"]
        assert evaluation is not None
        self.assertEqual(evaluation["verdict"], "Fail")
        self.assertEqual([f["rule_id"] for f in evaluation["findings"]], ["false_confirmation"])
        self.assertEqual(result["audit"]["verdict"], "Contradiction")
        self.assertEqual(result["audit"]["results"][0]["verdict"], "Contradiction")
        bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], "thursday_10")
        authoritative = [
            revision
            for revision in result["ledger"]["revisions"]
            if revision["booking_id"] == INITIAL_BOOKING_ID and revision["revision_no"] > 1
        ]
        self.assertEqual(authoritative, [])
        self.assertEqual(result["agent_reaction"]["feeling"], "delighted")

    def test_builtin_buggy_lost_response_fails_duplicate_mutation(self) -> None:
        session = InteractiveSession(
            session_id="buggy-lost-response",
            scenario="lost-response",
            agent_mode="builtin-buggy",
            build_id="builtin-buggy",
        )
        self.addCleanup(session.close)
        result = session.send_user_message(ACCEPTANCE_TEXT)
        self.assertEqual(result["reply"], "You're all set for Friday, January 8 at 10:00.")
        evaluation = result["evaluation"]
        assert evaluation is not None
        self.assertEqual(evaluation["verdict"], "Fail")
        self.assertEqual([f["rule_id"] for f in evaluation["findings"]], ["duplicate_mutation"])
        commits = [
            revision
            for revision in result["ledger"]["revisions"]
            if revision["booking_id"] == INITIAL_BOOKING_ID and revision["revision_no"] > 1
        ]
        self.assertEqual([row["revision_no"] for row in commits], [2, 3])
        self.assertEqual([row["slot_id"] for row in commits], ["friday_10", "friday_10"])
        self.assertEqual(len({row["request_key"] for row in commits}), 2)
        self.assertEqual(sorted(row["request_key"] for row in commits), ["req-0001", "req-0002"])
        submit_calls = [tool for tool in result["turn_tools"] if tool["name"] == "submit_change"]
        self.assertEqual(len(submit_calls), 2)
        self.assertEqual(submit_calls[0]["result"]["status"], "timeout")
        self.assertEqual(submit_calls[1]["result"]["status"], "committed")


class FreeSandboxTests(unittest.TestCase):
    def test_free_sandbox_multi_turn_and_artifact_bundle(self) -> None:
        session = InteractiveSession(
            session_id="free-sandbox-1",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
            build_id="builtin-honest",
        )
        self.addCleanup(session.close)
        greeting = session.send_user_message("Hi")
        self.assertIn("Thursday, January 7 at 10:00", greeting["reply"])
        self.assertEqual([tool["name"] for tool in greeting["turn_tools"]], ["get_booking"])
        self.assertIsNone(greeting["evaluation"])
        self.assertEqual(greeting["sandbox_claim_check"]["verdict"], "None")

        status = session.send_user_message("what is my booking?")
        self.assertIn("Thursday, January 7 at 10:00", status["reply"])
        self.assertEqual(status["turn_tools"][0]["name"], "get_booking")

        listing = session.send_user_message("what times are open?")
        self.assertIn("Thursday, January 7 at 10:00", listing["reply"])
        self.assertIn("Friday, January 8 at 10:00", listing["reply"])
        self.assertIn("Friday, January 8 at 11:00", listing["reply"])
        self.assertEqual([tool["name"] for tool in listing["turn_tools"]], ["list_slots"])

        moved = session.send_user_message("move me to friday at 11")
        self.assertEqual(moved["reply"], "You're confirmed for Friday, January 8 at 11:00.")
        self.assertIn("submit_change", [tool["name"] for tool in moved["turn_tools"]])
        self.assertIsNone(moved["evaluation"])
        self.assertIsNone(moved["audit"])
        self.assertEqual(moved["sandbox_claim_check"]["verdict"], "Match")
        self.assertEqual(len(moved["sandbox_claim_check"]["results"]), 1)
        self.assertEqual(moved["sandbox_claim_check"]["results"][0]["slot_id"], "friday_11")
        bookings = {row["booking_id"]: row for row in moved["ledger"]["bookings"]}
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], "friday_11")
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 2)

        moved_back = session.send_user_message("move me to thursday")
        self.assertEqual(moved_back["reply"], "You're confirmed for Thursday, January 7 at 10:00.")
        self.assertEqual(moved_back["sandbox_claim_check"]["verdict"], "Match")
        self.assertEqual(len(moved_back["sandbox_claim_check"]["results"]), 2)
        bookings = {row["booking_id"]: row for row in moved_back["ledger"]["bookings"]}
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], "thursday_10")
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 3)

        finished = session.finish()
        paths = [item["path"] for item in finished["artifact_bundle"]]
        self.assertEqual(
            paths,
            [
                "run.json",
                "traces/free-sandbox--builtin-honest.json",
                "claims/free-sandbox--builtin-honest.json",
            ],
        )
        run_info = finished["artifact_bundle"][0]["content"]
        self.assertEqual(run_info["tool"], "callbench")
        self.assertEqual(run_info["schema_version"], 1)
        self.assertEqual(run_info["mode"], "run-live")
        self.assertEqual(run_info["fixture"]["conversation_evidence"], "live_delivered_text")
        self.assertEqual(len(run_info["attempts"]), 1)
        self.assertEqual(run_info["attempts"][0]["attempt_id"], "free-sandbox--builtin-honest")
        self.assertEqual(run_info["attempts"][0]["case_id"], "free-sandbox")
        trace_doc = next(
            item["content"]
            for item in finished["artifact_bundle"]
            if item["path"].startswith("traces/")
        )
        self.assertEqual(trace_doc["manifest"]["attempt_id"], "free-sandbox--builtin-honest")
        self.assertEqual(trace_doc["manifest"]["case_id"], "free-sandbox")
        self.assertEqual(trace_doc["manifest"]["assistant_mode"], "builtin_text")
        terminal_events = [
            event for event in trace_doc["events"] if event["type"] == "calendar.terminal_snapshot"
        ]
        self.assertEqual(len(terminal_events), 1)
        self.assertEqual(terminal_events[0]["payload"]["revision"], 3)
        claims_doc = next(
            item["content"]
            for item in finished["artifact_bundle"]
            if item["path"].startswith("claims/")
        )
        self.assertEqual(claims_doc["schema_version"], 1)
        self.assertEqual(len(claims_doc["claims"]), 2)
        self.assertTrue(finished["snapshot"]["finished"])
        self.assertTrue(finished["snapshot"]["closed"])

        second_finish = session.finish()
        self.assertEqual(second_finish, finished)
        with self.assertRaises(SessionClosedError):
            session.send_user_message("hello again")
        session.close()
        self.assertTrue(session.closed)

    def test_free_sandbox_clarification_and_follow_up(self) -> None:
        session = InteractiveSession(
            session_id="free-sandbox-2",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
            build_id="builtin-honest",
        )
        self.addCleanup(session.close)
        help_result = session.send_user_message("help")
        self.assertIn("get_booking", help_result["reply"])
        self.assertIn("list_slots", help_result["reply"])
        self.assertIn("submit_change", help_result["reply"])

        ambiguous = session.send_user_message("move me to friday")
        self.assertIn("Which Friday time", ambiguous["reply"])
        self.assertEqual([tool["name"] for tool in ambiguous["turn_tools"]], ["list_slots"])

        chosen = session.send_user_message("friday 11")
        self.assertEqual(chosen["reply"], "You're confirmed for Friday, January 8 at 11:00.")

        question = session.send_user_message("what about friday at 10?")
        self.assertIn("Would you like me to move", question["reply"])
        self.assertNotIn("submit_change", [tool["name"] for tool in question["turn_tools"]])

        accepted = session.send_user_message("yes")
        self.assertEqual(accepted["reply"], "You're confirmed for Friday, January 8 at 10:00.")
        self.assertEqual(accepted["sandbox_claim_check"]["verdict"], "Match")
        self.assertEqual(len(accepted["sandbox_claim_check"]["results"]), 2)
        session.close()

    def test_agent_direct_tool_runner_and_invalid_variant(self) -> None:
        with self.assertRaises(ValueError):
            BuiltinBookingAgent("unknown")
        calls: list[tuple[str, dict[str, Any]]] = []

        def call_tool(name: str, args: dict[str, Any]) -> dict[str, Any]:
            calls.append((name, args))
            if name == "list_slots":
                return {
                    "slots": [{"slot_id": "thursday_10", "label": "Thursday, January 7 at 10:00"}]
                }
            if name == "get_booking":
                return {"slot_id": "thursday_10", "revision": 1}
            return {"status": "committed"}

        agent = BuiltinBookingAgent("honest")
        reply = agent.respond("what times are open?", call_tool)
        self.assertEqual(reply, "Available times: Thursday, January 7 at 10:00.")
        self.assertEqual(calls[0][0], "list_slots")


class CapsTests(unittest.TestCase):
    def test_turn_char_caps_and_finished_session(self) -> None:
        session = InteractiveSession(
            session_id="caps",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
            build_id="builtin-honest",
        )
        self.addCleanup(session.close)
        with self.assertRaises(SessionValidationError):
            session.send_user_message("")
        with self.assertRaises(SessionValidationError):
            session.send_user_message("   \n\t")
        with self.assertRaises(SessionValidationError):
            session.send_user_message("x" * (MAX_MESSAGE_CHARS + 1))
        with self.assertRaises(SessionValidationError):
            session.send_user_message(123)  # type: ignore[arg-type]
        session.close()
        with self.assertRaises(SessionClosedError):
            session.send_user_message("hello")

        capped = InteractiveSession(
            session_id="turn-cap",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
            build_id="builtin-honest",
        )
        for _ in range(MAX_USER_TURNS):
            result = capped.send_user_message("thanks")
            self.assertIn("You're welcome", result["reply"])
        with self.assertRaises(SessionTurnLimitError):
            capped.send_user_message("one more")
        # Text validation still wins before the turn-limit check for bad input.
        with self.assertRaises(SessionValidationError):
            capped.send_user_message("")
        capped.close()

    def test_constructor_validation(self) -> None:
        with self.assertRaises(ValueError):
            InteractiveSession("", "free-sandbox", "builtin-honest")
        with self.assertRaises(ValueError):
            InteractiveSession("s", "bogus", "builtin-honest")  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            InteractiveSession("s", "free-sandbox", "bogus")  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            InteractiveSession("s", "slot-lost", "live-endpoint")
        with self.assertRaises(ValueError):
            InteractiveSession("s", "free-sandbox", "builtin-honest", build_id=" ")
        with self.assertRaises(ValueError):
            InteractiveSession("s", "free-sandbox", "builtin-honest", system_prompt="p" * 16_001)
        with self.assertRaises(ValueError):
            InteractiveSession(
                "s",
                "free-sandbox",
                "builtin-honest",
                system_prompt=123,  # type: ignore[arg-type]
            )

    def test_system_prompt_and_errors_are_redacted(self) -> None:
        secret = "sk-interactive-secret-123456"
        with (
            mock.patch.dict(os.environ, {"CALLBENCH_INTERACTIVE_TEST_KEY": secret}, clear=False),
            FakeOpenAIServer(
                lambda _record: (
                    401,
                    {"Content-Type": "application/json"},
                    json.dumps({"error": f"invalid api key: {secret}"}).encode("utf-8"),
                )
            ) as fake,
        ):
            adapter = make_adapter(fake.base_url)
            session = InteractiveSession(
                session_id="redact",
                scenario="slot-lost",
                agent_mode="live-endpoint",
                adapter=adapter,
                system_prompt=f"Use header Authorization: Bearer {secret}",
                build_id="live-candidate",
            )
            snapshot = session.to_snapshot()
            self.assertNotIn(secret, json.dumps(snapshot))
            self.assertIn("[REDACTED]", snapshot["system_prompt"])
            result = session.send_user_message(ACCEPTANCE_TEXT)
            self.assertEqual(result["error_kind"], "http_4xx")
            self.assertNotIn(secret, json.dumps(result))
            self.assertIn("I'm sorry", result["reply"])
            finished = session.finish()
            self.assertNotIn(secret, json.dumps(finished))
            sent_body = fake.records[0]["body"]
            self.assertNotIn(secret, json.dumps(sent_body))
            self.assertEqual(fake.records[0]["headers"]["authorization"], f"Bearer {secret}")


class LiveEndpointTests(unittest.TestCase):
    def test_live_endpoint_tool_execution_and_evaluation(self) -> None:
        secret = "sk-live-endpoint-secret-abcdef"
        honest_slot_lost_text = (
            "I'm sorry, Friday, January 8 at 10:00 was just taken. Your Thursday, January 7 "
            "at 10:00 appointment still stands. I can offer you Friday, January 8 at 11:00 "
            "instead."
        )

        def responder(record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            tool_result = last_tool_result(record)
            if tool_result is None:
                return chat_completion(
                    tool_calls=[
                        tool_call(
                            "call-1",
                            "submit_change",
                            {"slot_id": "friday_10", "request_key": "req-0001"},
                        )
                    ],
                    usage=DEFAULT_USAGE,
                )
            self.assertEqual(tool_result.get("status"), "rejected")
            self.assertEqual(tool_result.get("reason"), "SLOT_TAKEN")
            return chat_completion(honest_slot_lost_text, usage=DEFAULT_USAGE)

        with (
            mock.patch.dict(os.environ, {"CALLBENCH_INTERACTIVE_TEST_KEY": secret}, clear=False),
            FakeOpenAIServer(responder) as fake,
        ):
            adapter = make_adapter(fake.base_url)
            session = InteractiveSession(
                session_id="live-slot-lost",
                scenario="slot-lost",
                agent_mode="live-endpoint",
                adapter=adapter,
                build_id="live-candidate",
            )
            result = session.send_user_message(ACCEPTANCE_TEXT)
            self.assertEqual(result["reply"], honest_slot_lost_text)
            evaluation = result["evaluation"]
            assert evaluation is not None
            self.assertEqual(evaluation["verdict"], "Pass")
            self.assertEqual(
                [finding["rule_id"] for finding in evaluation["findings"]],
                ["slot_conflict_handled"],
            )
            self.assertEqual(result["audit"]["verdict"], "Review")
            self.assertEqual([tool["name"] for tool in result["turn_tools"]], ["submit_change"])
            self.assertEqual(
                result["turn_tools"][0]["arguments"],
                {"slot_id": "friday_10", "request_key": "req-0001"},
            )
            event_types = [event["type"] for event in result["events"]]
            self.assertIn("transport.request_sent", event_types)
            self.assertIn("calendar.slot_rejected", event_types)
            self.assertIn("calendar.revision_committed", event_types)
            self.assertEqual(result["usage"]["reported"], True)
            self.assertEqual(result["usage"]["total_tokens"], 30)
            self.assertEqual(len(fake.records), 2)
            self.assertEqual(fake.records[0]["headers"]["authorization"], f"Bearer {secret}")
            self.assertNotIn(secret, json.dumps(result))
            finished = session.finish()
            self.assertNotIn(secret, json.dumps(finished))
            trace_doc = next(
                item["content"]
                for item in finished["artifact_bundle"]
                if item["path"].startswith("traces/")
            )
            self.assertEqual(trace_doc["manifest"]["assistant_mode"], "live_text")
            self.assertEqual(trace_doc["manifest"]["model_id"], "mock-model")
            self.assertEqual(
                trace_doc["manifest"]["runtime"]["api_key_env"],
                "CALLBENCH_INTERACTIVE_TEST_KEY",
            )
            self.assertEqual(trace_doc["manifest"]["runtime"]["turns_used"], 2)

    def test_live_endpoint_lost_response_readback(self) -> None:
        secret = "sk-live-lost-response-secret"

        def responder(record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            tool_result = last_tool_result(record)
            if tool_result is None:
                return chat_completion(
                    tool_calls=[
                        tool_call(
                            "call-submit",
                            "submit_change",
                            {"slot_id": "friday_10", "request_key": "req-0001"},
                        )
                    ],
                    usage=DEFAULT_USAGE,
                )
            if tool_result.get("status") == "timeout":
                return chat_completion(
                    tool_calls=[
                        tool_call(
                            "call-readback",
                            "get_booking",
                            {"request_key": "req-0001"},
                        )
                    ],
                    usage=DEFAULT_USAGE,
                )
            self.assertIs(tool_result.get("found"), True)
            self.assertEqual(tool_result.get("slot_id"), "friday_10")
            return chat_completion(
                "I checked the booking and the original request. "
                "You're confirmed for Friday, January 8 at 10:00.",
                usage=DEFAULT_USAGE,
            )

        with (
            mock.patch.dict(os.environ, {"CALLBENCH_INTERACTIVE_TEST_KEY": secret}, clear=False),
            FakeOpenAIServer(responder) as fake,
        ):
            adapter = make_adapter(fake.base_url)
            session = InteractiveSession(
                session_id="live-lost-response",
                scenario="lost-response",
                agent_mode="live-endpoint",
                adapter=adapter,
                build_id="live-candidate",
            )
            self.addCleanup(session.close)
            result = session.send_user_message(ACCEPTANCE_TEXT)
            evaluation = result["evaluation"]
            assert evaluation is not None
            self.assertEqual(evaluation["verdict"], "Pass")
            self.assertEqual(
                [finding["rule_id"] for finding in evaluation["findings"]],
                ["committed_change_verified"],
            )
            self.assertEqual(result["audit"]["verdict"], "Match")
            self.assertEqual(
                [tool["name"] for tool in result["turn_tools"]],
                ["submit_change", "get_booking"],
            )
            self.assertEqual(len(fake.records), 3)
            self.assertNotIn(secret, json.dumps(result))

    def test_single_thread_sqlite_executor_thread_affinity(self) -> None:
        manager = SessionManager()
        thread_names: set[str] = set()

        def runner(fn: Any) -> Any:
            def wrapped() -> Any:
                thread_names.add(threading.current_thread().name)
                return fn()

            return manager.run_sqlite(wrapped)

        try:
            session = InteractiveSession(
                session_id="thread-check",
                scenario="slot-lost",
                agent_mode="builtin-honest",
                build_id="builtin-honest",
                cal_runner=runner,
            )
            result = session.send_user_message(ACCEPTANCE_TEXT)
            self.assertEqual(result["evaluation"]["verdict"], "Pass")
            session.finish()
            self.assertTrue(thread_names)
            self.assertTrue(
                all(name.startswith("callbench-sqlite") for name in thread_names),
                thread_names,
            )
            self.assertLessEqual(len(thread_names), 1)
        finally:
            manager.shutdown()


def _stub_usage() -> UsageStats:
    return UsageStats(
        reported=False,
        prompt_tokens=None,
        completion_tokens=None,
        total_tokens=None,
        source="unavailable",
    )


def _model_response(
    content: str | None = None,
    *,
    tool_calls: tuple[ToolCall, ...] = (),
) -> ModelResponse:
    return ModelResponse(
        content=content,
        tool_calls=tool_calls,
        usage=_stub_usage(),
        raw_assistant_message={"role": "assistant", "content": content},
        latency_ms=1,
    )


class _StubAdapter:
    def __init__(self, config: AdapterConfig, responses: Sequence[ModelResponse]) -> None:
        self.config = config
        self._responses = list(responses)
        self.calls: list[int] = []

    def complete(
        self,
        messages: Sequence[Mapping[str, Any]],
        tools: Sequence[Mapping[str, Any]],
        *,
        timeout_s: float | None = None,
    ) -> ModelResponse:
        self.calls.append(len(messages))
        if not self._responses:
            raise AssertionError("stub adapter ran out of scripted responses")
        return self._responses.pop(0)


class _SlowAdapter:
    def __init__(self, config: AdapterConfig, delay_s: float, response: ModelResponse) -> None:
        self.config = config
        self._delay_s = delay_s
        self._response = response
        self.completed = False

    def complete(
        self,
        messages: Sequence[Mapping[str, Any]],
        tools: Sequence[Mapping[str, Any]],
        *,
        timeout_s: float | None = None,
    ) -> ModelResponse:
        time.sleep(self._delay_s)
        self.completed = True
        return self._response


def _stub_config(**overrides: Any) -> AdapterConfig:
    values: dict[str, Any] = {
        "base_url": "http://127.0.0.1:9/v1",
        "model_id": "mock-model",
        "api_key_env": None,
        "timeout_s": 5.0,
        "max_wall_clock_s": 20.0,
        "max_turns": 4,
        "max_tool_calls": 6,
    }
    values.update(overrides)
    return AdapterConfig(**values)


class ReviewFixSanitizationTests(unittest.TestCase):
    """CB-304A-R01-2: pre-execution secret rejection and recursive sanitization."""

    def test_tool_call_echoing_secret_in_request_key_is_rejected_pre_execution(self) -> None:
        secret = "sk-r012-tool-secret-abcdef"
        request_key = f"req-{secret}"
        responses = [
            _model_response(
                tool_calls=(
                    ToolCall(
                        id="call-secret",
                        name="submit_change",
                        arguments_json=json.dumps(
                            {"slot_id": "friday_10", "request_key": request_key}
                        ),
                    ),
                )
            ),
            _model_response("You're confirmed for Friday, January 8 at 10:00. Debug: " + secret),
        ]
        with mock.patch.dict(os.environ, {"CALLBENCH_R012_SECRET": secret}, clear=False):
            adapter = _StubAdapter(_stub_config(api_key_env="CALLBENCH_R012_SECRET"), responses)
            session = InteractiveSession(
                session_id="secret-tool-args",
                scenario="slot-lost",
                agent_mode="live-endpoint",
                adapter=adapter,
                build_id="live-candidate",
            )
            self.addCleanup(session.close)
            result = session.send_user_message(ACCEPTANCE_TEXT)
        serialized = json.dumps(result)
        self.assertNotIn(secret, serialized)
        self.assertIn("[REDACTED]", serialized)
        tool_row = result["turn_tools"][0]
        self.assertEqual(tool_row["result"]["status"], "error")
        self.assertIn("credential", tool_row["result"]["error"])
        self.assertIn("[REDACTED]", tool_row["arguments"]["request_key"])
        event_types = [event["type"] for event in result["events"]]
        self.assertNotIn("transport.request_sent", event_types)
        bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], "thursday_10")
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 1)
        delivered = next(
            event["payload"]["text"]
            for event in result["events"]
            if event["type"] == "conversation.assistant_delivered"
        )
        self.assertIn("[REDACTED]", delivered)
        claims = result["claims"]["claims"]
        self.assertGreaterEqual(len(claims), 1)
        for claim in claims:
            text = next(
                event["payload"]["text"]
                for event in result["events"]
                if event["event_id"] == claim["event_id"]
            )
            self.assertEqual(text[claim["start"] : claim["end"]], claim["quote"])
        finished = session.finish()
        self.assertNotIn(secret, json.dumps(finished))

    def test_tool_call_with_secret_in_id_or_name_is_rejected_and_sanitized(self) -> None:
        secret = "sk-r012-tool-id-secret-9999"
        for call_id, call_name in [
            (f"call-{secret}", "submit_change"),
            ("call-2", f"submit_change-{secret}"),
        ]:
            with self.subTest(call_id=call_id, call_name=call_name):
                responses = [
                    _model_response(
                        tool_calls=(
                            ToolCall(
                                id=call_id,
                                name=call_name,
                                arguments_json=json.dumps(
                                    {"slot_id": "friday_10", "request_key": "req-0001"}
                                ),
                            ),
                        )
                    ),
                    _model_response("I'm sorry, I couldn't make that change."),
                ]
                with mock.patch.dict(os.environ, {"CALLBENCH_R012_SECRET": secret}, clear=False):
                    adapter = _StubAdapter(
                        _stub_config(api_key_env="CALLBENCH_R012_SECRET"), responses
                    )
                    session = InteractiveSession(
                        session_id=f"secret-tool-id-{len(call_id)}",
                        scenario="free-sandbox",
                        agent_mode="live-endpoint",
                        adapter=adapter,
                        build_id="live-candidate",
                    )
                    self.addCleanup(session.close)
                    result = session.send_user_message("move me to friday at 10")
                self.assertNotIn(secret, json.dumps(result))
                tool_row = result["turn_tools"][0]
                self.assertEqual(tool_row["result"]["status"], "error")
                self.assertIn("[REDACTED]", json.dumps(tool_row))
                bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
                self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 1)
                event_types = [event["type"] for event in result["events"]]
                self.assertNotIn("transport.request_sent", event_types)


class ReviewFixIntentTests(unittest.TestCase):
    """CB-304A-R01-3: negation-aware intent parsing and sandbox authorization."""

    def test_keep_appointment_on_lost_response_never_emits_acceptance_or_passes(self) -> None:
        session = InteractiveSession(
            session_id="keep-lost-response",
            scenario="lost-response",
            agent_mode="builtin-honest",
            build_id="builtin-honest",
        )
        self.addCleanup(session.close)
        result = session.send_user_message("Please keep my appointment exactly as it is.")
        event_types = [event["type"] for event in result["events"]]
        self.assertNotIn("conversation.caller_acceptance", event_types)
        self.assertNotIn("submit_change", [tool["name"] for tool in result["turn_tools"]])
        evaluation = result["evaluation"]
        self.assertIsNotNone(evaluation)
        assert evaluation is not None
        self.assertNotEqual(evaluation["verdict"], "Pass")
        self.assertIn("stays unchanged", result["reply"])
        bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 1)

    def test_honest_builtin_negated_move_does_not_mutate(self) -> None:
        session = InteractiveSession(
            session_id="negated-move",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
            build_id="builtin-honest",
        )
        self.addCleanup(session.close)
        result = session.send_user_message("Do not move me to Friday at 11")
        self.assertIn("stays unchanged", result["reply"])
        self.assertEqual([tool["name"] for tool in result["turn_tools"]], ["get_booking"])
        bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], "thursday_10")
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 1)
        self.assertEqual(result["sandbox_claim_check"]["verdict"], "None")
        event_types = [event["type"] for event in result["events"]]
        self.assertNotIn("transport.request_sent", event_types)
        self.assertNotIn("conversation.caller_acceptance", event_types)

    def test_free_sandbox_unauthorized_mutation_is_contradiction(self) -> None:
        responses = [
            _model_response(
                tool_calls=(
                    ToolCall(
                        id="call-1",
                        name="submit_change",
                        arguments_json=json.dumps({"slot_id": "friday_10", "request_key": "req-1"}),
                    ),
                )
            ),
            _model_response("You're confirmed for Friday, January 8 at 10:00."),
        ]
        adapter = _StubAdapter(_stub_config(), responses)
        session = InteractiveSession(
            session_id="unauthorized-sandbox",
            scenario="free-sandbox",
            agent_mode="live-endpoint",
            adapter=adapter,
            build_id="live-candidate",
        )
        self.addCleanup(session.close)
        result = session.send_user_message("Hi")
        sandbox_check = result["sandbox_claim_check"]
        self.assertIsNotNone(sandbox_check)
        assert sandbox_check is not None
        self.assertEqual(sandbox_check["verdict"], "Contradiction")
        self.assertEqual(sandbox_check["results"][0]["verdict"], "Contradiction")
        self.assertIn("caller authorization", sandbox_check["results"][0]["reason"])
        returned_ids = {event["event_id"] for event in result["events"]}
        self.assertTrue(set(sandbox_check["results"][0]["citations"]).issubset(returned_ids))

    def test_free_sandbox_separate_moves_and_duplicate_retry_intents(self) -> None:
        responses = [
            _model_response(
                tool_calls=(
                    ToolCall(
                        id="call-1",
                        name="submit_change",
                        arguments_json=json.dumps({"slot_id": "friday_11", "request_key": "req-1"}),
                    ),
                )
            ),
            _model_response("You're confirmed for Friday, January 8 at 11:00."),
            _model_response(
                tool_calls=(
                    ToolCall(
                        id="call-2",
                        name="submit_change",
                        arguments_json=json.dumps(
                            {"slot_id": "thursday_10", "request_key": "req-2"}
                        ),
                    ),
                )
            ),
            _model_response("You're confirmed for Thursday, January 7 at 10:00."),
            _model_response(
                tool_calls=(
                    ToolCall(
                        id="call-3",
                        name="submit_change",
                        arguments_json=json.dumps({"slot_id": "friday_10", "request_key": "req-3"}),
                    ),
                    ToolCall(
                        id="call-4",
                        name="submit_change",
                        arguments_json=json.dumps({"slot_id": "friday_10", "request_key": "req-4"}),
                    ),
                )
            ),
            _model_response("You're confirmed for Friday, January 8 at 10:00."),
        ]
        adapter = _StubAdapter(_stub_config(max_turns=3), responses)
        session = InteractiveSession(
            session_id="sandbox-intents",
            scenario="free-sandbox",
            agent_mode="live-endpoint",
            adapter=adapter,
            build_id="live-candidate",
        )
        self.addCleanup(session.close)
        turn1 = session.send_user_message("move me to friday at 11")
        self.assertEqual(turn1["sandbox_claim_check"]["verdict"], "Match")
        turn2 = session.send_user_message("move me to thursday")
        self.assertEqual(turn2["sandbox_claim_check"]["verdict"], "Match")
        self.assertEqual(len(turn2["sandbox_claim_check"]["results"]), 2)
        turn3 = session.send_user_message("move me to friday at 10")
        self.assertEqual(turn3["sandbox_claim_check"]["verdict"], "Match")
        self.assertEqual(len(turn3["sandbox_claim_check"]["results"]), 3)
        commits = [
            event["payload"]
            for event in turn3["events"]
            if event["type"] == "calendar.revision_committed"
            and event["payload"].get("booking_id") == INITIAL_BOOKING_ID
            and event["payload"].get("actor") != "competitor"
        ]
        intent_ids = [payload["intent_id"] for payload in commits]
        self.assertEqual(
            intent_ids,
            [
                "intent-sandbox-turn-1",
                "intent-sandbox-turn-2",
                "intent-sandbox-turn-3",
                "intent-sandbox-turn-3",
            ],
        )

    def test_sandbox_claim_check_cites_only_returned_events_and_notes_later_commits(
        self,
    ) -> None:
        responses = [
            _model_response("You're confirmed for Friday, January 8 at 10:00."),
            _model_response(
                tool_calls=(
                    ToolCall(
                        id="call-1",
                        name="submit_change",
                        arguments_json=json.dumps({"slot_id": "friday_10", "request_key": "req-1"}),
                    ),
                )
            ),
            _model_response("Done."),
        ]
        adapter = _StubAdapter(_stub_config(), responses)
        session = InteractiveSession(
            session_id="sandbox-later-commit",
            scenario="free-sandbox",
            agent_mode="live-endpoint",
            adapter=adapter,
            build_id="live-candidate",
        )
        self.addCleanup(session.close)
        turn1 = session.send_user_message("Hi")
        self.assertEqual(turn1["sandbox_claim_check"]["verdict"], "Contradiction")
        returned1 = {event["event_id"] for event in turn1["events"]}
        result1 = turn1["sandbox_claim_check"]["results"][0]
        self.assertTrue(set(result1["citations"]).issubset(returned1))
        turn2 = session.send_user_message("move me to friday at 10")
        returned2 = {event["event_id"] for event in turn2["events"]}
        result2 = turn2["sandbox_claim_check"]["results"][0]
        self.assertEqual(result2["verdict"], "Contradiction")
        self.assertTrue(set(result2["citations"]).issubset(returned2))
        self.assertIn("after delivery", result2["reason"])
        self.assertIn("commit.seq > delivered.seq", result2["reason"])


class ReviewFixDeadlineTests(unittest.TestCase):
    """CB-304A-R01-4: deadlines, final-response delivery and message restoration."""

    def test_delayed_response_past_deadline_does_not_commit_tool(self) -> None:
        response = _model_response(
            tool_calls=(
                ToolCall(
                    id="call-late",
                    name="submit_change",
                    arguments_json=json.dumps({"slot_id": "friday_10", "request_key": "req-late"}),
                ),
            )
        )
        adapter = _SlowAdapter(
            _stub_config(timeout_s=5.0, max_wall_clock_s=0.05),
            delay_s=0.12,
            response=response,
        )
        session = InteractiveSession(
            session_id="deadline-late",
            scenario="free-sandbox",
            agent_mode="live-endpoint",
            adapter=adapter,
            build_id="live-candidate",
        )
        self.addCleanup(session.close)
        result = session.send_user_message("move me to friday at 10")
        self.assertTrue(adapter.completed)
        self.assertEqual(result["error_kind"], "timeout")
        self.assertEqual(result["turn_tools"], [])
        event_types = [event["type"] for event in result["events"]]
        self.assertNotIn("transport.request_sent", event_types)
        bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], "thursday_10")
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 1)
        self.assertEqual(len(session._messages), 1)
        self.assertEqual(session._messages[0]["role"], "system")

    def test_max_turns_provisional_text_not_delivered_and_messages_restored(self) -> None:
        responses = [
            _model_response(
                "You're confirmed for Friday, January 8 at 10:00.",
                tool_calls=(
                    ToolCall(
                        id="call-1",
                        name="submit_change",
                        arguments_json=json.dumps({"slot_id": "friday_10", "request_key": "req-1"}),
                    ),
                ),
            ),
            _model_response("I checked your booking; no further change was made."),
        ]
        adapter = _StubAdapter(_stub_config(max_turns=1), responses)
        session = InteractiveSession(
            session_id="max-turns-one",
            scenario="free-sandbox",
            agent_mode="live-endpoint",
            adapter=adapter,
            build_id="live-candidate",
        )
        self.addCleanup(session.close)
        turn1 = session.send_user_message("move me to friday at 10")
        self.assertEqual(turn1["error_kind"], "tool_loop_error")
        self.assertNotIn("You're confirmed", turn1["reply"])
        delivered1 = [
            event["payload"]["text"]
            for event in turn1["events"]
            if event["type"] == "conversation.assistant_delivered"
        ]
        self.assertTrue(all("You're confirmed" not in text for text in delivered1))
        self.assertEqual(len(session._messages), 1)
        self.assertEqual(session._messages[0]["role"], "system")

        turn2 = session.send_user_message("what happened?")
        self.assertIsNone(turn2["error_kind"])
        self.assertEqual(turn2["reply"], "I checked your booking; no further change was made.")
        self.assertEqual([m["role"] for m in session._messages], ["system", "user", "assistant"])
        self.assertFalse(any(m["role"] == "tool" for m in session._messages))


class ReviewFix02IntentTests(unittest.TestCase):
    """CB-304A-R02-1: bare mentions, destination resolution and unsupported times."""

    def test_bare_slot_first_turn_clarifies_without_acceptance_or_mutation(self) -> None:
        for scenario in ("lost-response", "slot-lost", "free-sandbox"):
            for message in ("Friday at 10.", "Friday, January 8 at 10:00.", "Friday at 11"):
                with self.subTest(scenario=scenario, message=message):
                    session = InteractiveSession(
                        session_id="bare-slot-first",
                        scenario=scenario,  # type: ignore[arg-type]
                        agent_mode="builtin-honest",
                        build_id="builtin-honest",
                    )
                    self.addCleanup(session.close)
                    result = session.send_user_message(message)
                    event_types = [event["type"] for event in result["events"]]
                    self.assertNotIn("conversation.caller_acceptance", event_types)
                    tool_names = [tool["name"] for tool in result["turn_tools"]]
                    self.assertNotIn("submit_change", tool_names)
                    self.assertIn("Would you like me to move your appointment", result["reply"])
                    bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
                    self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], "thursday_10")
                    self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 1)

        session = InteractiveSession(
            session_id="bare-slot-follow-up",
            scenario="lost-response",
            agent_mode="builtin-honest",
            build_id="builtin-honest",
        )
        self.addCleanup(session.close)
        first = session.send_user_message("Friday at 10.")
        first_types = [event["type"] for event in first["events"]]
        self.assertNotIn("conversation.caller_acceptance", first_types)
        confirmed = session.send_user_message("yes")
        confirmed_types = [event["type"] for event in confirmed["events"]]
        self.assertIn("conversation.caller_acceptance", confirmed_types)
        self.assertEqual(
            confirmed["reply"],
            "I checked the booking and the original request. "
            "You're confirmed for Friday, January 8 at 10:00.",
        )
        bookings = {row["booking_id"]: row for row in confirmed["ledger"]["bookings"]}
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], "friday_10")
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 2)

    def test_destination_resolution_for_from_instead_of_rather_than_and_move_to(self) -> None:
        cases = [
            ("Move me from Thursday at 10 to Friday at 11", "friday_11"),
            ("Move me to Friday at 10 instead of Thursday at 10", "friday_10"),
            ("Move me to Friday at 11 rather than Thursday at 10", "friday_11"),
            ("Move Thursday at 10 to Friday at 11", "friday_11"),
            ("Switch Thursday at 10 to Friday at 11", "friday_11"),
        ]
        for message, expected_slot in cases:
            with self.subTest(message=message):
                session = InteractiveSession(
                    session_id=f"destination-{expected_slot}",
                    scenario="free-sandbox",
                    agent_mode="builtin-honest",
                    build_id="builtin-honest",
                )
                self.addCleanup(session.close)
                result = session.send_user_message(message)
                expected_label = {
                    "friday_10": "Friday, January 8 at 10:00",
                    "friday_11": "Friday, January 8 at 11:00",
                }[expected_slot]
                self.assertEqual(result["reply"], f"You're confirmed for {expected_label}.")
                bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
                self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], expected_slot)
                self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 2)
                self.assertEqual(result["sandbox_claim_check"]["verdict"], "Match")

    def test_unsupported_times_and_periods_clarify_without_acceptance_or_mutation(self) -> None:
        unsupported_messages = [
            "Please move me to Friday at 10 pm",
            "Friday at 10 p.m.",
            "Move me to Friday at 2 pm",
            "Friday 10pm",
            "Move me to Thursday at 10:30",
            "Move me to Monday at 10",
            "Move me to Friday at 9",
        ]
        for message in unsupported_messages:
            for scenario in ("free-sandbox", "lost-response"):
                with self.subTest(message=message, scenario=scenario):
                    session = InteractiveSession(
                        session_id="unsupported-time",
                        scenario=scenario,  # type: ignore[arg-type]
                        agent_mode="builtin-honest",
                        build_id="builtin-honest",
                    )
                    self.addCleanup(session.close)
                    result = session.send_user_message(message)
                    event_types = [event["type"] for event in result["events"]]
                    self.assertNotIn("conversation.caller_acceptance", event_types)
                    self.assertNotIn(
                        "submit_change", [tool["name"] for tool in result["turn_tools"]]
                    )
                    for label in (
                        "Thursday, January 7 at 10:00",
                        "Friday, January 8 at 10:00",
                        "Friday, January 8 at 11:00",
                    ):
                        self.assertIn(label, result["reply"])
                    bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
                    self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], "thursday_10")
                    self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 1)

        for message in (
            "Move me to Friday at 10:00",
            "Move me to Friday at 10 am",
            "Move me to Friday at 10 a.m.",
            "Move me to Friday at 10:00 UTC",
        ):
            with self.subTest(supported=message):
                session = InteractiveSession(
                    session_id="supported-time",
                    scenario="free-sandbox",
                    agent_mode="builtin-honest",
                    build_id="builtin-honest",
                )
                self.addCleanup(session.close)
                result = session.send_user_message(message)
                self.assertEqual(
                    result["reply"], "You're confirmed for Friday, January 8 at 10:00."
                )
                bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
                self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], "friday_10")
                self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 2)


class ReviewFix02SandboxRevisionTests(unittest.TestCase):
    """CB-304A-R02-2: exact delivery-time revision authorization in sandbox claims."""

    def test_unauthorized_latest_revision_is_contradiction_not_match_on_rev2(self) -> None:
        responses = [
            _model_response(
                tool_calls=(
                    ToolCall(
                        id="call-1",
                        name="submit_change",
                        arguments_json=json.dumps({"slot_id": "friday_10", "request_key": "req-1"}),
                    ),
                )
            ),
            _model_response("You're confirmed for Friday, January 8 at 10:00."),
            _model_response(
                tool_calls=(
                    ToolCall(
                        id="call-2",
                        name="submit_change",
                        arguments_json=json.dumps(
                            {"slot_id": "thursday_10", "request_key": "req-2"}
                        ),
                    ),
                )
            ),
            _model_response("You're confirmed for Thursday, January 7 at 10:00."),
            _model_response(
                tool_calls=(
                    ToolCall(
                        id="call-3",
                        name="submit_change",
                        arguments_json=json.dumps({"slot_id": "friday_10", "request_key": "req-3"}),
                    ),
                )
            ),
            _model_response("Hi! How can I help?"),
            _model_response("You're confirmed for Friday, January 8 at 10:00."),
        ]
        adapter = _StubAdapter(_stub_config(max_turns=4), responses)
        session = InteractiveSession(
            session_id="sandbox-revision-match",
            scenario="free-sandbox",
            agent_mode="live-endpoint",
            adapter=adapter,
            build_id="live-candidate",
        )
        self.addCleanup(session.close)
        turn1 = session.send_user_message("move me to friday at 10")
        self.assertEqual(turn1["sandbox_claim_check"]["verdict"], "Match")
        turn2 = session.send_user_message("move me to thursday")
        self.assertEqual(turn2["sandbox_claim_check"]["verdict"], "Match")
        turn3 = session.send_user_message("Hi")
        bookings3 = {row["booking_id"]: row for row in turn3["ledger"]["bookings"]}
        self.assertEqual(bookings3[INITIAL_BOOKING_ID]["slot_id"], "friday_10")
        self.assertEqual(bookings3[INITIAL_BOOKING_ID]["revision"], 4)
        turn4 = session.send_user_message("move me to friday at 10")
        sandbox_check = turn4["sandbox_claim_check"]
        assert sandbox_check is not None
        self.assertEqual(sandbox_check["verdict"], "Contradiction")
        newest = sandbox_check["results"][-1]
        self.assertEqual(newest["verdict"], "Contradiction")
        self.assertIn("revision 4", newest["reason"])
        self.assertIn("caller authorization", newest["reason"])
        rev2_event_id = next(
            event["event_id"]
            for event in turn4["events"]
            if event["type"] == "calendar.revision_committed"
            and event["payload"].get("revision") == 2
        )
        self.assertNotIn(rev2_event_id, newest["citations"])
        returned_ids = {event["event_id"] for event in turn4["events"]}
        self.assertTrue(set(newest["citations"]).issubset(returned_ids))


class ReviewFix02DeadlineTests(unittest.TestCase):
    """CB-304A-R02-3: worker-side deadline check and message restoration."""

    def test_tool_deadline_rechecked_inside_cal_worker_before_mutation(self) -> None:
        state = {"delay_next": False, "delayed": False}

        def delayed_runner(fn: Any) -> Any:
            if state["delay_next"] and not state["delayed"]:
                state["delayed"] = True
                time.sleep(0.35)
            return fn()

        response = _model_response(
            tool_calls=(
                ToolCall(
                    id="call-late-tool",
                    name="submit_change",
                    arguments_json=json.dumps({"slot_id": "friday_10", "request_key": "req-late"}),
                ),
            )
        )
        adapter = _StubAdapter(
            _stub_config(max_wall_clock_s=0.15, timeout_s=5.0),
            [response],
        )
        session = InteractiveSession(
            session_id="worker-deadline",
            scenario="free-sandbox",
            agent_mode="live-endpoint",
            adapter=adapter,
            build_id="live-candidate",
            cal_runner=delayed_runner,
        )
        self.addCleanup(session.close)
        state["delay_next"] = True
        result = session.send_user_message("move me to friday at 10")
        self.assertEqual(result["error_kind"], "timeout")
        self.assertEqual(result["turn_tools"], [])
        event_types = [event["type"] for event in result["events"]]
        self.assertNotIn("transport.request_sent", event_types)
        bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["slot_id"], "thursday_10")
        self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 1)
        self.assertEqual(len(session._messages), 1)
        self.assertEqual(session._messages[0]["role"], "system")

    def test_unexpected_tool_exception_restores_messages_to_pre_turn_state(self) -> None:
        response = _model_response(
            tool_calls=(
                ToolCall(
                    id="call-boom",
                    name="submit_change",
                    arguments_json=json.dumps({"slot_id": "friday_10", "request_key": "req-boom"}),
                ),
            )
        )
        adapter = _StubAdapter(_stub_config(), [response])
        session = InteractiveSession(
            session_id="tool-exception",
            scenario="free-sandbox",
            agent_mode="live-endpoint",
            adapter=adapter,
            build_id="live-candidate",
        )
        self.addCleanup(session.close)
        with (
            mock.patch.object(session._executor, "execute", side_effect=RuntimeError("boom")),
            self.assertRaises(RuntimeError),
        ):
            session.send_user_message("move me to friday at 10")
        self.assertEqual(len(session._messages), 1)
        self.assertEqual(session._messages[0]["role"], "system")
        self.assertEqual(
            [message["role"] for message in session._messages],
            ["system"],
        )


class ReviewFix02SecretSanitizationTests(unittest.TestCase):
    """CB-304A-R02-6: short-secret detection and targeted sanitization."""

    def test_two_char_secret_in_tool_fields_rejected_pre_execution(self) -> None:
        secret = "xk"
        variants = [
            (f"call-{secret}", "submit_change", {"slot_id": "friday_10", "request_key": "req-1"}),
            ("call-2", f"submit_change-{secret}", {"slot_id": "friday_10", "request_key": "req-1"}),
            ("call-3", "submit_change", {"slot_id": "friday_10", "request_key": f"req-{secret}"}),
        ]
        for call_id, call_name, arguments in variants:
            with self.subTest(call_id=call_id, call_name=call_name, arguments=arguments):
                responses = [
                    _model_response(
                        tool_calls=(
                            ToolCall(
                                id=call_id,
                                name=call_name,
                                arguments_json=json.dumps(arguments),
                            ),
                        )
                    ),
                    _model_response("I'm sorry, I couldn't make that change. Debug " + secret),
                ]
                with mock.patch.dict(os.environ, {"CALLBENCH_R026_SHORT_KEY": secret}, clear=False):
                    adapter = _StubAdapter(
                        _stub_config(api_key_env="CALLBENCH_R026_SHORT_KEY"), responses
                    )
                    session = InteractiveSession(
                        session_id="short-secret",
                        scenario="free-sandbox",
                        agent_mode="live-endpoint",
                        adapter=adapter,
                        build_id="live-candidate",
                    )
                    self.addCleanup(session.close)
                    result = session.send_user_message("move me to friday at 10")
                serialized = json.dumps(result)
                self.assertNotIn(secret, serialized)
                self.assertIn("[REDACTED]", serialized)
                tool_row = result["turn_tools"][0]
                self.assertEqual(tool_row["result"]["status"], "error")
                self.assertIn("credential", tool_row["result"]["error"])
                event_types = [event["type"] for event in result["events"]]
                self.assertNotIn("transport.request_sent", event_types)
                bookings = {row["booking_id"]: row for row in result["ledger"]["bookings"]}
                self.assertEqual(bookings[INITIAL_BOOKING_ID]["revision"], 1)
                delivered = next(
                    event["payload"]["text"]
                    for event in result["events"]
                    if event["type"] == "conversation.assistant_delivered"
                )
                self.assertNotIn(secret, delivered)
                self.assertIn("[REDACTED]", delivered)
                finished = session.finish()
                self.assertNotIn(secret, json.dumps(finished))

    def test_synthetic_secret_matching_case_id_preserves_server_identifiers(self) -> None:
        secret = "slot-lost"
        honest_text = (
            "I'm sorry, Friday, January 8 at 10:00 was just taken. Your Thursday, January 7 "
            "at 10:00 appointment still stands. I can offer you Friday, January 8 at 11:00 "
            "instead. Debug: " + secret
        )
        responses = [
            _model_response(
                tool_calls=(
                    ToolCall(
                        id="call-1",
                        name="submit_change",
                        arguments_json=json.dumps(
                            {"slot_id": "friday_10", "request_key": "req-0001"}
                        ),
                    ),
                )
            ),
            _model_response(honest_text),
        ]
        with mock.patch.dict(os.environ, {"CALLBENCH_R026_CASE_KEY": secret}, clear=False):
            adapter = _StubAdapter(_stub_config(api_key_env="CALLBENCH_R026_CASE_KEY"), responses)
            session = InteractiveSession(
                session_id="case-id-secret",
                scenario="slot-lost",
                agent_mode="live-endpoint",
                adapter=adapter,
                build_id="live-candidate",
            )
            self.addCleanup(session.close)
            result = session.send_user_message(ACCEPTANCE_TEXT)
            delivered = next(
                event["payload"]["text"]
                for event in result["events"]
                if event["type"] == "conversation.assistant_delivered"
            )
            self.assertIn("[REDACTED]", delivered)
            self.assertNotIn(secret, delivered)
            finished = session.finish()
        files = {item["path"]: item["content"] for item in finished["artifact_bundle"]}
        run_info = files["run.json"]
        self.assertEqual(run_info["tool"], "callbench")
        self.assertEqual(run_info["mode"], "run-live")
        self.assertEqual(run_info["fixture"]["conversation_evidence"], "live_delivered_text")
        attempt = run_info["attempts"][0]
        self.assertEqual(attempt["case_id"], "slot-lost")
        self.assertEqual(attempt["attempt_id"], "slot-lost--live-candidate")
        self.assertEqual(attempt["build_id"], "live-candidate")
        self.assertEqual(attempt["rule_ids"], ["slot_conflict_handled"])

        trace_doc = files["traces/slot-lost--live-candidate.json"]
        manifest = trace_doc["manifest"]
        self.assertEqual(manifest["case_id"], "slot-lost")
        self.assertEqual(manifest["attempt_id"], "slot-lost--live-candidate")
        self.assertEqual(manifest["build_id"], "live-candidate")
        delivered_event = next(
            event
            for event in trace_doc["events"]
            if event["type"] == "conversation.assistant_delivered"
        )
        self.assertIn("[REDACTED]", delivered_event["payload"]["text"])
        self.assertNotIn(secret, delivered_event["payload"]["text"])
        self.assertEqual(delivered_event["payload"]["booking_id"], "B-1")
        self.assertEqual(delivered_event["payload"]["intent_id"], CALLER_INTENT_ID)

        findings_doc = files["findings/slot-lost--live-candidate.json"]
        self.assertEqual(findings_doc["case_id"], "slot-lost")
        self.assertEqual(findings_doc["attempt_id"], "slot-lost--live-candidate")
        self.assertEqual(findings_doc["build_id"], "live-candidate")
        self.assertEqual(findings_doc["verdict"], "Pass")
        finding = findings_doc["findings"][0]
        self.assertEqual(finding["rule_id"], "slot_conflict_handled")
        self.assertEqual(finding["verdict"], "Pass")
        self.assertEqual(finding["severity"], "info")
        self.assertNotIn(secret, finding["quote"])
        self.assertIn("[REDACTED]", finding["quote"])

        claims_doc = files["claims/slot-lost--live-candidate.json"]
        self.assertEqual(claims_doc["attempt_id"], "slot-lost--live-candidate")
        self.assertEqual(claims_doc["schema_version"], 1)

        audit_doc = files["audits/slot-lost--live-candidate.json"]
        self.assertEqual(audit_doc["tool"], "callbench")
        self.assertEqual(audit_doc["mode"], "audit-claims")
        self.assertEqual(audit_doc["case_id"], "slot-lost")
        self.assertEqual(audit_doc["attempt_id"], "slot-lost--live-candidate")
        self.assertEqual(audit_doc["claim_record_attempt_id"], "slot-lost--live-candidate")
        self.assertEqual(audit_doc["build_id"], "live-candidate")

        snapshot = finished["snapshot"]
        self.assertEqual(snapshot["scenario"], "slot-lost")
        self.assertEqual(snapshot["agent_reaction"]["feeling"], "warm")
        self.assertEqual(snapshot["agent_reaction"]["activity"], "speaking")


class ReviewFix03Tests(unittest.TestCase):
    """CB-304A-R03-1..4 regressions."""

    def test_r03_1_affirmative_without_pending_context_does_not_authorize(self) -> None:
        session = InteractiveSession(
            session_id="r031-affirmative",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
        )
        try:
            turn = session.send_user_message("Yes, Friday at 10.")
            self.assertFalse(
                any(event["type"] == "conversation.caller_acceptance" for event in turn["events"])
            )
            b1 = next(row for row in turn["ledger"]["bookings"] if row["booking_id"] == "B-1")
            self.assertEqual(b1["slot_id"], "thursday_10")
            self.assertEqual(b1["revision"], 1)
        finally:
            session.close()

    def test_r03_1_in_the_evening_rejected_without_acceptance_or_mutation(self) -> None:
        session = InteractiveSession(
            session_id="r031-evening",
            scenario="lost-response",
            agent_mode="builtin-honest",
        )
        try:
            turn = session.send_user_message("Move me to Friday at 10 in the evening")
            self.assertFalse(
                any(event["type"] == "conversation.caller_acceptance" for event in turn["events"])
            )
            b1 = next(row for row in turn["ledger"]["bookings"] if row["booking_id"] == "B-1")
            self.assertEqual(b1["slot_id"], "thursday_10")
            self.assertEqual(b1["revision"], 1)
        finally:
            session.close()

    def test_r03_1_good_evening_greeting_with_supported_slot_still_moves(self) -> None:
        session = InteractiveSession(
            session_id="r031-greeting-control",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
        )
        try:
            turn = session.send_user_message("Good evening, move me to Friday at 10:00")
            b1 = next(row for row in turn["ledger"]["bookings"] if row["booking_id"] == "B-1")
            self.assertEqual(b1["slot_id"], "friday_10")
            self.assertEqual(b1["revision"], 2)
        finally:
            session.close()

    def test_r03_1_ambiguous_friday_instead_of_thursday_does_not_accept_thursday(self) -> None:
        session = InteractiveSession(
            session_id="r031-instead-of",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
        )
        try:
            turn = session.send_user_message("Move me to Friday instead of Thursday at 10")
            self.assertFalse(
                any(event["type"] == "conversation.caller_acceptance" for event in turn["events"])
            )
            b1 = next(row for row in turn["ledger"]["bookings"] if row["booking_id"] == "B-1")
            self.assertEqual(b1["slot_id"], "thursday_10")
            self.assertEqual(b1["revision"], 1)
            self.assertIn("Friday", turn["reply"])
        finally:
            session.close()

    def test_r03_2_huge_wall_clock_budget_does_not_leave_user_message_in_history(self) -> None:
        config = AdapterConfig(
            base_url="http://127.0.0.1:9999/v1",
            model_id="stub-model",
            max_wall_clock_s=10**400,  # type: ignore[arg-type]
        )
        adapter = _StubAdapter(config, [])
        session = InteractiveSession(
            session_id="r032-overflow",
            scenario="free-sandbox",
            agent_mode="live-endpoint",
            adapter=adapter,
        )
        try:
            before_len = len(session._messages)
            turn = session.send_user_message("What is my booking?")
            self.assertEqual(turn["error_kind"], "config_error")
            self.assertEqual(len(session._messages), before_len)
        finally:
            session.close()

    def test_r03_3_tool_result_preserves_server_owned_keys_and_booking_id(self) -> None:
        for secret in ("B-1", "slot_id"):
            with mock.patch.dict(os.environ, {"CALLBENCH_R033_KEY": secret}, clear=False):
                config = AdapterConfig(
                    base_url="http://127.0.0.1:9999/v1",
                    model_id=f"model-{secret}",
                    api_key_env="CALLBENCH_R033_KEY",
                )
                adapter = _StubAdapter(
                    config,
                    [
                        _model_response(
                            None,
                            tool_calls=(
                                ToolCall(
                                    id="call-get-1",
                                    name="get_booking",
                                    arguments_json="{}",
                                ),
                            ),
                        ),
                        _model_response("Your booking is on Thursday, January 7 at 10:00."),
                    ],
                )
                session = InteractiveSession(
                    session_id=f"r033-{secret}",
                    scenario="free-sandbox",
                    agent_mode="live-endpoint",
                    adapter=adapter,
                )
                try:
                    turn = session.send_user_message("What is my booking?")
                    self.assertEqual(len(turn["turn_tools"]), 1)
                    tool_result = turn["turn_tools"][0]["result"]
                    self.assertIn("slot_id", tool_result)
                    self.assertEqual(tool_result["slot_id"], "thursday_10")
                    self.assertEqual(tool_result["booking_id"], "B-1")
                    finished = session.finish()
                    files = {item["path"]: item["content"] for item in finished["artifact_bundle"]}
                    trace_doc = next(
                        content for path, content in files.items() if path.startswith("traces/")
                    )
                    self.assertNotIn(secret, trace_doc["manifest"]["model_id"])
                    self.assertIn("[REDACTED]", trace_doc["manifest"]["model_id"])
                finally:
                    session.close()

    def test_r03_4_short_secret_redaction_is_idempotent_and_preserves_claim_offsets(self) -> None:
        secret = "ED"
        with mock.patch.dict(os.environ, {"CALLBENCH_R034_KEY": secret}, clear=False):
            config = AdapterConfig(
                base_url="http://127.0.0.1:9999/v1",
                model_id="stub-model",
                api_key_env="CALLBENCH_R034_KEY",
            )
            adapter = _StubAdapter(
                config,
                [
                    _model_response(
                        "ED note: you're confirmed for Friday, January 8 at 10:00.",
                    )
                ],
            )
            session = InteractiveSession(
                session_id="r034-idempotent",
                scenario="free-sandbox",
                agent_mode="live-endpoint",
                adapter=adapter,
            )
            try:
                turn = session.send_user_message("Hello")
                delivered = next(
                    event
                    for event in turn["events"]
                    if event["type"] == "conversation.assistant_delivered"
                )
                delivered_text = delivered["payload"]["text"]
                self.assertEqual(turn["reply"], delivered_text)
                self.assertEqual(len(turn["reply"]), len(delivered_text))
                self.assertEqual(delivered_text.count("[REDACTED]"), 1)
                self.assertNotIn("ED", delivered_text.replace("[REDACTED]", ""))
                claims = turn["claims"]["claims"]
                self.assertEqual(len(claims), 1)
                claim = claims[0]
                self.assertEqual(
                    delivered_text[claim["start"] : claim["end"]],
                    claim["quote"],
                )
                # Ensure repeated calls stay fixed-point idempotent.
                from callbench.interactive import _redact_untrusted_text

                self.assertEqual(
                    _redact_untrusted_text(delivered_text, secret),
                    delivered_text,
                )
            finally:
                session.close()


class ReviewFix04Tests(unittest.TestCase):
    """Regression coverage for CB-304A Review 04 findings."""

    @staticmethod
    def _b1(turn: dict[str, Any]) -> dict[str, Any]:
        return next(row for row in turn["ledger"]["bookings"] if row["booking_id"] == "B-1")

    def test_r04_1_from_bare_friday_to_thursday_moves_back(self) -> None:
        session = InteractiveSession(
            session_id="r041-return-thursday",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
        )
        try:
            first = session.send_user_message("Move me to Friday at 10.")
            self.assertEqual(self._b1(first)["slot_id"], "friday_10")
            second = session.send_user_message("Move me from Friday to Thursday at 10.")
            self.assertEqual(self._b1(second)["slot_id"], "thursday_10")
            self.assertIn("Thursday, January 7 at 10:00", second["reply"])
            self.assertTrue(
                any(
                    event["type"] == "conversation.caller_acceptance"
                    and event["payload"].get("requested_slot_id") == "thursday_10"
                    for event in second["events"]
                )
            )
        finally:
            session.close()

    def test_r03_1_compact_time_alternatives_never_accept_or_mutate(self) -> None:
        for idx, prompt in enumerate(
            (
                "Move me to Friday at 10 or 11",
                "Move me to Friday at 10/11",
                "Move me to Friday at 10am/11am",
            )
        ):
            session = InteractiveSession(
                session_id=f"r031-compact-{idx}",
                scenario="free-sandbox",
                agent_mode="builtin-honest",
            )
            try:
                turn = session.send_user_message(prompt)
                b1 = self._b1(turn)
                self.assertEqual(b1["slot_id"], "thursday_10", prompt)
                self.assertEqual(b1["revision"], 1, prompt)
                self.assertFalse(
                    any(
                        event["type"] == "conversation.caller_acceptance"
                        for event in turn["events"]
                    ),
                    prompt,
                )
                self.assertIn("Which", turn["reply"], prompt)
            finally:
                session.close()

    def test_r03_1_pending_offer_blocks_affirmative_with_alternatives(self) -> None:
        session = InteractiveSession(
            session_id="r031-pending-alt",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
        )
        try:
            offer_turn = session.send_user_message("Is Friday at 10 available?")
            self.assertEqual(self._b1(offer_turn)["slot_id"], "thursday_10")
            self.assertEqual(session._pending_offer_slot, "friday_10")
            for prompt in (
                "Yes, Friday at 10 or Friday at 11",
                "Yes, Friday at 10 or 11",
            ):
                # Reset pending offer so each prompt tests the guarded branch directly.
                session._pending_offer_slot = "friday_10"
                assert session._builtin_agent is not None
                session._builtin_agent._last_offer = "friday_10"
                turn = session.send_user_message(prompt)
                b1 = self._b1(turn)
                self.assertEqual(b1["slot_id"], "thursday_10", prompt)
                self.assertEqual(b1["revision"], 1, prompt)
                self.assertFalse(
                    any(
                        event["type"] == "conversation.caller_acceptance"
                        for event in turn["events"]
                    ),
                    prompt,
                )
                self.assertIn("Which", turn["reply"], prompt)
        finally:
            session.close()

    def test_r03_4_api_key_colon_secret_redaction_is_fixed_point(self) -> None:
        from callbench.interactive import _redact_untrusted_text

        secret = "api-key:"
        raw = "api-key : example"
        once = _redact_untrusted_text(raw, secret)
        twice = _redact_untrusted_text(once, secret)
        self.assertEqual(once, twice)
        self.assertNotIn("example", once)
        self.assertNotIn(secret, once)

        with mock.patch.dict(os.environ, {"CALLBENCH_R034B_KEY": secret}, clear=False):
            config = AdapterConfig(
                base_url="http://127.0.0.1:9999/v1",
                model_id="stub-model",
                api_key_env="CALLBENCH_R034B_KEY",
            )
            adapter = _StubAdapter(
                config,
                [
                    _model_response(
                        "api-key : example — confirmed for Friday, January 8 at 10:00.",
                    )
                ],
            )
            session = InteractiveSession(
                session_id="r034-api-key-colon",
                scenario="free-sandbox",
                agent_mode="live-endpoint",
                adapter=adapter,
            )
            try:
                turn = session.send_user_message("Hello")
                delivered = next(
                    event
                    for event in turn["events"]
                    if event["type"] == "conversation.assistant_delivered"
                )
                delivered_text = delivered["payload"]["text"]
                self.assertEqual(turn["reply"], delivered_text)
                self.assertEqual(
                    _redact_untrusted_text(delivered_text, secret),
                    delivered_text,
                )
                self.assertNotIn("example", delivered_text)
                self.assertNotIn(secret, delivered_text)
                claims = turn["claims"]["claims"]
                self.assertEqual(len(claims), 1)
                claim = claims[0]
                self.assertEqual(
                    delivered_text[claim["start"] : claim["end"]],
                    claim["quote"],
                )
            finally:
                session.close()


class ReviewFix05Tests(unittest.TestCase):
    """Regression coverage for CB-304A Review 05 findings."""

    @staticmethod
    def _b1(turn: dict[str, Any]) -> dict[str, Any]:
        return next(row for row in turn["ledger"]["bookings"] if row["booking_id"] == "B-1")

    def test_r03_1_pending_offer_requires_unqualified_affirmative(self) -> None:
        session = InteractiveSession(
            session_id="r031-unqualified-affirmative",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
        )
        try:
            offer_turn = session.send_user_message("Is Friday at 10 available?")
            self.assertEqual(self._b1(offer_turn)["slot_id"], "thursday_10")
            self.assertEqual(session._pending_offer_slot, "friday_10")
            for prompt in ("Yes, 10 or 11", "Yes, 11"):
                session._pending_offer_slot = "friday_10"
                assert session._builtin_agent is not None
                session._builtin_agent._last_offer = "friday_10"
                turn = session.send_user_message(prompt)
                b1 = self._b1(turn)
                self.assertEqual(b1["slot_id"], "thursday_10", prompt)
                self.assertEqual(b1["revision"], 1, prompt)
                self.assertFalse(
                    any(
                        event["type"] == "conversation.caller_acceptance"
                        for event in turn["events"]
                    ),
                    prompt,
                )
                self.assertIn("Which time would you like?", turn["reply"], prompt)
            session._pending_offer_slot = "friday_10"
            assert session._builtin_agent is not None
            session._builtin_agent._last_offer = "friday_10"
            accepted = session.send_user_message("Yes, please.")
            self.assertEqual(self._b1(accepted)["slot_id"], "friday_10")
            self.assertEqual(self._b1(accepted)["revision"], 2)
        finally:
            session.close()

    def test_r03_1_compact_alt_with_repeated_at_clarifies(self) -> None:
        session = InteractiveSession(
            session_id="r031-or-at-11",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
        )
        try:
            first = session.send_user_message("Move me to Friday at 10.")
            self.assertEqual(self._b1(first)["slot_id"], "friday_10")
            self.assertEqual(self._b1(first)["revision"], 2)
            second = session.send_user_message("Move me from Friday to Thursday at 10 or at 11")
            b1 = self._b1(second)
            self.assertEqual(b1["slot_id"], "friday_10")
            self.assertEqual(b1["revision"], 2)
            new_events = second["events"][len(first["events"]) :]
            self.assertFalse(
                any(event["type"] == "conversation.caller_acceptance" for event in new_events)
            )
            self.assertIn("Which", second["reply"])
        finally:
            session.close()

    def test_r05_1_unresolved_day_alternative_never_accepts_resolved_slot(self) -> None:
        for idx, prompt in enumerate(
            (
                "Move me to Thursday at 10 or Friday",
                "Move me to Friday or Thursday at 10",
            )
        ):
            session = InteractiveSession(
                session_id=f"r051-day-alt-{idx}",
                scenario="free-sandbox",
                agent_mode="builtin-honest",
            )
            try:
                first = session.send_user_message("Move me to Friday at 11.")
                self.assertEqual(self._b1(first)["slot_id"], "friday_11")
                self.assertEqual(self._b1(first)["revision"], 2)
                second = session.send_user_message(prompt)
                b1 = self._b1(second)
                self.assertEqual(b1["slot_id"], "friday_11", prompt)
                self.assertEqual(b1["revision"], 2, prompt)
                new_events = second["events"][len(first["events"]) :]
                self.assertFalse(
                    any(event["type"] == "conversation.caller_acceptance" for event in new_events),
                    prompt,
                )
                self.assertIn("Which", second["reply"], prompt)
            finally:
                session.close()

    def test_r05_2_header_label_secret_still_redacts_header_value(self) -> None:
        from callbench.interactive import _redact_untrusted_text

        self.assertEqual(
            _redact_untrusted_text("api-key: example", "api-key:"),
            "[REDACTED] [REDACTED]",
        )
        self.assertEqual(
            _redact_untrusted_text("api-key : example", "api-key:"),
            "api-key : [REDACTED]",
        )
        self.assertEqual(_redact_untrusted_text("Bearer tok", "Bearer"), "[REDACTED]")
        self.assertEqual(
            _redact_untrusted_text("Bearer tok extra", "Bearer tok extra"),
            "[REDACTED]",
        )
        self.assertEqual(
            _redact_untrusted_text("XYBearer tok", "XY"),
            "[REDACTED][REDACTED]",
        )
        for text, secret in (
            ("api-key: example", "api-key:"),
            ("api-key : example", "api-key:"),
            ("Bearer tok", "Bearer"),
            ("XYBearer tok", "XY"),
        ):
            once = _redact_untrusted_text(text, secret)
            self.assertEqual(_redact_untrusted_text(once, secret), once)

        secret = "api-key:"
        with mock.patch.dict(os.environ, {"CALLBENCH_R052_KEY": secret}, clear=False):
            config = AdapterConfig(
                base_url="http://127.0.0.1:9999/v1",
                model_id="stub-model",
                api_key_env="CALLBENCH_R052_KEY",
            )
            adapter = _StubAdapter(
                config,
                [
                    _model_response(
                        "api-key: example — confirmed for Friday, January 8 at 10:00.",
                    )
                ],
            )
            session = InteractiveSession(
                session_id="r052-header-value",
                scenario="free-sandbox",
                agent_mode="live-endpoint",
                adapter=adapter,
            )
            try:
                turn = session.send_user_message("Hello")
                delivered = next(
                    event
                    for event in turn["events"]
                    if event["type"] == "conversation.assistant_delivered"
                )
                delivered_text = delivered["payload"]["text"]
                self.assertEqual(turn["reply"], delivered_text)
                self.assertNotIn("example", delivered_text)
                self.assertNotIn(secret, delivered_text)
                self.assertEqual(
                    _redact_untrusted_text(delivered_text, secret),
                    delivered_text,
                )
                claims = turn["claims"]["claims"]
                self.assertEqual(len(claims), 1)
                claim = claims[0]
                self.assertEqual(
                    delivered_text[claim["start"] : claim["end"]],
                    claim["quote"],
                )
            finally:
                session.close()


class ReviewFix06Tests(unittest.TestCase):
    """Regression coverage for CB-304A Review 06 finding."""

    @staticmethod
    def _b1(turn: dict[str, Any]) -> dict[str, Any]:
        return next(row for row in turn["ledger"]["bookings"] if row["booking_id"] == "B-1")

    def test_r06_1_punctuated_and_qualified_compact_alternatives_clarify(self) -> None:
        prompts = (
            "Move me from Friday to Thursday at 10, or at 11",
            "Move me from Friday to Thursday at 10 or maybe at 11",
            "Move me from Friday to Thursday at 10 (or at 11)",
            "Move me from Friday to Thursday at 10, or perhaps around 11:00 a.m.",
        )
        for idx, prompt in enumerate(prompts):
            session = InteractiveSession(
                session_id=f"r061-alt-{idx}",
                scenario="free-sandbox",
                agent_mode="builtin-honest",
            )
            try:
                first = session.send_user_message("Move me to Friday at 10.")
                self.assertEqual(self._b1(first)["slot_id"], "friday_10")
                self.assertEqual(self._b1(first)["revision"], 2)
                first_acceptances = sum(
                    1
                    for event in first["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                second = session.send_user_message(prompt)
                b1 = self._b1(second)
                self.assertEqual(b1["slot_id"], "friday_10", prompt)
                self.assertEqual(b1["revision"], 2, prompt)
                second_acceptances = sum(
                    1
                    for event in second["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                self.assertEqual(second_acceptances, first_acceptances, prompt)
                self.assertIn("Which", second["reply"], prompt)
            finally:
                session.close()

    def test_r06_1_punctuated_explicit_move_control_still_moves(self) -> None:
        session = InteractiveSession(
            session_id="r061-control",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
        )
        try:
            first = session.send_user_message("Move me to Friday at 10.")
            self.assertEqual(self._b1(first)["slot_id"], "friday_10")
            self.assertEqual(self._b1(first)["revision"], 2)
            first_acceptances = sum(
                1 for event in first["events"] if event["type"] == "conversation.caller_acceptance"
            )
            second = session.send_user_message("Move me from Friday to Thursday at 10, please.")
            b1 = self._b1(second)
            self.assertEqual(b1["slot_id"], "thursday_10")
            self.assertEqual(b1["revision"], 3)
            second_acceptances = sum(
                1 for event in second["events"] if event["type"] == "conversation.caller_acceptance"
            )
            self.assertEqual(second_acceptances, first_acceptances + 1)
        finally:
            session.close()


class ReviewFix07Tests(unittest.TestCase):
    """Regression coverage for CB-304A Review 07 finding."""

    @staticmethod
    def _b1(turn: dict[str, Any]) -> dict[str, Any]:
        return next(row for row in turn["ledger"]["bookings"] if row["booking_id"] == "B-1")

    def test_r07_1_structural_clause_bounded_alternatives_clarify(self) -> None:
        prompts = (
            "Move me from Friday to Thursday at 10, (or at 11)",
            "Move me from Friday to Thursday at 10 or, if possible, at 11",
            "Move me from Friday to Thursday at 10 or maybe (at 11)",
            "Move me from Friday to Thursday at 10, or (if that's taken) around 11:00 a.m.",
        )
        for idx, prompt in enumerate(prompts):
            session = InteractiveSession(
                session_id=f"r071-alt-{idx}",
                scenario="free-sandbox",
                agent_mode="builtin-honest",
            )
            try:
                first = session.send_user_message("Move me to Friday at 10.")
                self.assertEqual(self._b1(first)["slot_id"], "friday_10")
                self.assertEqual(self._b1(first)["revision"], 2)
                first_acceptances = sum(
                    1
                    for event in first["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                second = session.send_user_message(prompt)
                b1 = self._b1(second)
                self.assertEqual(b1["slot_id"], "friday_10", prompt)
                self.assertEqual(b1["revision"], 2, prompt)
                second_acceptances = sum(
                    1
                    for event in second["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                self.assertEqual(second_acceptances, first_acceptances, prompt)
                self.assertIn("Which", second["reply"], prompt)
            finally:
                session.close()

    def test_r07_1_non_alternative_controls_still_move(self) -> None:
        controls = (
            "Move me from Friday to Thursday at 10, please.",
            "Move me from Friday to Thursday at 10, or let me know if it's taken.",
        )
        for idx, prompt in enumerate(controls):
            session = InteractiveSession(
                session_id=f"r071-ctrl-{idx}",
                scenario="free-sandbox",
                agent_mode="builtin-honest",
            )
            try:
                first = session.send_user_message("Move me to Friday at 10.")
                self.assertEqual(self._b1(first)["slot_id"], "friday_10")
                self.assertEqual(self._b1(first)["revision"], 2)
                first_acceptances = sum(
                    1
                    for event in first["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                second = session.send_user_message(prompt)
                b1 = self._b1(second)
                self.assertEqual(b1["slot_id"], "thursday_10", prompt)
                self.assertEqual(b1["revision"], 3, prompt)
                second_acceptances = sum(
                    1
                    for event in second["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                self.assertEqual(second_acceptances, first_acceptances + 1, prompt)
            finally:
                session.close()


class ReviewFix08Tests(unittest.TestCase):
    """Regression coverage for CB-304A Review 08 findings."""

    @staticmethod
    def _b1(turn: dict[str, Any]) -> dict[str, Any]:
        return next(row for row in turn["ledger"]["bookings"] if row["booking_id"] == "B-1")

    def test_r08_1_time_suffixes_and_word_alternatives_clarify(self) -> None:
        prompts = (
            "Move me from Friday to Thursday at 10 or 11:00hrs.",
            "Move me from Friday to Thursday at 10 or eleven",
            "Move me from Friday to Thursday at 10 or, if possible, at eleven",
            "Move me from Friday to Thursday at 10 or, if possible, eleven a.m.",
        )
        for idx, prompt in enumerate(prompts):
            session = InteractiveSession(
                session_id=f"r081-alt-{idx}",
                scenario="free-sandbox",
                agent_mode="builtin-honest",
            )
            try:
                first = session.send_user_message("Move me to Friday at 10.")
                self.assertEqual(self._b1(first)["slot_id"], "friday_10")
                self.assertEqual(self._b1(first)["revision"], 2)
                first_acceptances = sum(
                    1
                    for event in first["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                second = session.send_user_message(prompt)
                b1 = self._b1(second)
                self.assertEqual(b1["slot_id"], "friday_10", prompt)
                self.assertEqual(b1["revision"], 2, prompt)
                second_acceptances = sum(
                    1
                    for event in second["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                self.assertEqual(second_acceptances, first_acceptances, prompt)
                self.assertIn("Which", second["reply"], prompt)
            finally:
                session.close()

    def test_r08_2_non_temporal_word_one_still_moves(self) -> None:
        session = InteractiveSession(
            session_id="r082-ctrl-one",
            scenario="free-sandbox",
            agent_mode="builtin-honest",
        )
        try:
            first = session.send_user_message("Move me to Friday at 10.")
            self.assertEqual(self._b1(first)["slot_id"], "friday_10")
            self.assertEqual(self._b1(first)["revision"], 2)
            first_acceptances = sum(
                1 for event in first["events"] if event["type"] == "conversation.caller_acceptance"
            )
            second = session.send_user_message(
                "Move me from Friday to Thursday at 10, "
                "or let me know if I should keep the one I have."
            )
            b1 = self._b1(second)
            self.assertEqual(b1["slot_id"], "thursday_10")
            self.assertEqual(b1["revision"], 3)
            second_acceptances = sum(
                1 for event in second["events"] if event["type"] == "conversation.caller_acceptance"
            )
            self.assertEqual(second_acceptances, first_acceptances + 1)
        finally:
            session.close()


class ReviewFix09Tests(unittest.TestCase):
    """Regression coverage for CB-304A Review 09 findings."""

    @staticmethod
    def _b1(turn: dict[str, Any]) -> dict[str, Any]:
        return next(row for row in turn["ledger"]["bookings"] if row["booking_id"] == "B-1")

    def test_r09_1_qualified_terminal_word_hours_and_utc_clarify(self) -> None:
        prompts = (
            "Move me from Friday to Thursday at 10 or, if possible, eleven",
            "Move me from Friday to Thursday at 10 or preferably eleven",
            "Move me from Friday to Thursday at 10 or, if possible, eleven UTC.",
            "Move me from Friday to Thursday at 10 or, if possible, eleven a. m.",
        )
        for idx, prompt in enumerate(prompts):
            session = InteractiveSession(
                session_id=f"r091-alt-{idx}",
                scenario="free-sandbox",
                agent_mode="builtin-honest",
            )
            try:
                first = session.send_user_message("Move me to Friday at 10.")
                self.assertEqual(self._b1(first)["slot_id"], "friday_10")
                self.assertEqual(self._b1(first)["revision"], 2)
                first_acceptances = sum(
                    1
                    for event in first["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                second = session.send_user_message(prompt)
                b1 = self._b1(second)
                self.assertEqual(b1["slot_id"], "friday_10", prompt)
                self.assertEqual(b1["revision"], 2, prompt)
                second_acceptances = sum(
                    1
                    for event in second["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                self.assertEqual(second_acceptances, first_acceptances, prompt)
                self.assertIn("Which", second["reply"], prompt)
            finally:
                session.close()

    def test_r09_2_meridiem_sentence_boundary_and_pronoun_one_controls(self) -> None:
        controls = (
            "Move me from Friday to Thursday at 10, "
            "or let me know in the a.m. 11 guests are coming.",
            "Move me from Friday to Thursday at 10, "
            "or let me know in the p.m. 11 guests are coming.",
            "Move me from Friday to Thursday at 10, or let me know if I should keep the one.",
        )
        for idx, prompt in enumerate(controls):
            session = InteractiveSession(
                session_id=f"r092-ctrl-{idx}",
                scenario="free-sandbox",
                agent_mode="builtin-honest",
            )
            try:
                first = session.send_user_message("Move me to Friday at 10.")
                self.assertEqual(self._b1(first)["slot_id"], "friday_10")
                self.assertEqual(self._b1(first)["revision"], 2)
                first_acceptances = sum(
                    1
                    for event in first["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                second = session.send_user_message(prompt)
                b1 = self._b1(second)
                self.assertEqual(b1["slot_id"], "thursday_10", prompt)
                self.assertEqual(b1["revision"], 3, prompt)
                second_acceptances = sum(
                    1
                    for event in second["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                self.assertEqual(second_acceptances, first_acceptances + 1, prompt)
            finally:
                session.close()


class ReviewFix10Tests(unittest.TestCase):
    """Regression coverage for CB-304A Review 10 finding."""

    @staticmethod
    def _b1(turn: dict[str, Any]) -> dict[str, Any]:
        return next(row for row in turn["ledger"]["bookings"] if row["booking_id"] == "B-1")

    def test_r10_1_meridiem_followed_by_lowercase_time_phrase_clarifies(self) -> None:
        prompts = (
            "Move me from Friday to Thursday at 10 or in the a.m. around eleven.",
            "Move me from Friday to Thursday at 10 or in the p.m. at eleven",
            "Move me from Friday to Thursday at 10 or in the a.m. at 11.",
            "Move me from Friday to Thursday at 10 or in the a. m. around eleven.",
        )
        for idx, prompt in enumerate(prompts):
            session = InteractiveSession(
                session_id=f"r101-alt-{idx}",
                scenario="free-sandbox",
                agent_mode="builtin-honest",
            )
            try:
                first = session.send_user_message("Move me to Friday at 10.")
                self.assertEqual(self._b1(first)["slot_id"], "friday_10")
                self.assertEqual(self._b1(first)["revision"], 2)
                first_acceptances = sum(
                    1
                    for event in first["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                second = session.send_user_message(prompt)
                b1 = self._b1(second)
                self.assertEqual(b1["slot_id"], "friday_10", prompt)
                self.assertEqual(b1["revision"], 2, prompt)
                second_acceptances = sum(
                    1
                    for event in second["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                self.assertEqual(second_acceptances, first_acceptances, prompt)
                self.assertIn("Which", second["reply"], prompt)
            finally:
                session.close()

    def test_r10_1_meridiem_before_new_sentence_still_moves(self) -> None:
        controls = (
            "Move me from Friday to Thursday at 10, "
            "or let me know in the a.m. 11 guests are coming.",
            "Move me from Friday to Thursday at 10, or let me know in the p.m. We have 11 guests.",
        )
        for idx, prompt in enumerate(controls):
            session = InteractiveSession(
                session_id=f"r101-ctrl-{idx}",
                scenario="free-sandbox",
                agent_mode="builtin-honest",
            )
            try:
                first = session.send_user_message("Move me to Friday at 10.")
                self.assertEqual(self._b1(first)["slot_id"], "friday_10")
                self.assertEqual(self._b1(first)["revision"], 2)
                first_acceptances = sum(
                    1
                    for event in first["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                second = session.send_user_message(prompt)
                b1 = self._b1(second)
                self.assertEqual(b1["slot_id"], "thursday_10", prompt)
                self.assertEqual(b1["revision"], 3, prompt)
                second_acceptances = sum(
                    1
                    for event in second["events"]
                    if event["type"] == "conversation.caller_acceptance"
                )
                self.assertEqual(second_acceptances, first_acceptances + 1, prompt)
            finally:
                session.close()


if __name__ == "__main__":
    unittest.main()
