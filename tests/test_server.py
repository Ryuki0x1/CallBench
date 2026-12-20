"""CB-304A loopback server, security middleware, runtime and artifact tests."""

from __future__ import annotations

import contextlib
import http.client
import http.server
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path
from typing import Any
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from callbench.calendar import BookingCalendar  # noqa: E402
from callbench.interactive import MAX_SYSTEM_PROMPT_CHARS, MAX_USER_TURNS  # noqa: E402
from callbench.scenarios import ACCEPTANCE_TEXT  # noqa: E402
from callbench.server import (  # noqa: E402
    MAX_BODY_BYTES,
    MAX_CANCELLED_SESSION_IDS,
    MAX_CONCURRENT_SUITES,
    MAX_SESSIONS,
    ServiceUnavailableError,
    SessionCancelledError,
    SessionManager,
    SessionNotFoundError,
    create_server,
    is_valid_loopback_host_header,
    is_valid_loopback_origin,
    normalize_loopback_host,
)
from callbench.trace import safe_slug  # noqa: E402

DEFAULT_USAGE = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}


def run_cli(*args: str) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["PYTHONPATH"] = str(SRC) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    env["PYTHONUTF8"] = "1"
    return subprocess.run(
        [sys.executable, "-m", "callbench", *args],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
        timeout=20,
    )


class ServerFixture:
    def __init__(
        self,
        *,
        host: str = "127.0.0.1",
        static_dir: str | Path | None = None,
        manager: SessionManager | None = None,
        approved_endpoints: list[str] | None = None,
    ) -> None:
        self.httpd = create_server(
            host,
            0,
            static_dir=static_dir,
            manager=manager,
            approved_endpoints=approved_endpoints,
        )
        self.port = int(self.httpd.server_address[1])
        self._thread = threading.Thread(
            target=self.httpd.serve_forever,
            kwargs={"poll_interval": 0.02},
            daemon=True,
        )

    def __enter__(self) -> ServerFixture:
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self._thread.join(timeout=3)

    def request(
        self,
        method: str,
        path: str,
        *,
        body: Any = None,
        raw_body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        data: bytes | None
        if raw_body is not None:
            data = raw_body
        elif body is not None:
            data = json.dumps(body).encode("utf-8")
        else:
            data = None
        request_headers: dict[str, str] = {"Host": f"127.0.0.1:{self.port}"}
        if data is not None:
            request_headers["Content-Type"] = "application/json"
        if headers:
            request_headers.update(headers)
        try:
            conn.request(method, path, body=data, headers=request_headers)
            response = conn.getresponse()
            raw = response.read()
            response_headers = {key.lower(): value for key, value in response.getheaders()}
            return response.status, response_headers, raw
        finally:
            conn.close()

    def raw_request(
        self,
        method: str,
        path: str,
        header_pairs: list[tuple[str, str]],
        body: bytes = b"",
    ) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
            for name, value in header_pairs:
                conn.putheader(name, value)
            conn.endheaders(body if body else None)
            response = conn.getresponse()
            raw = response.read()
            response_headers = {key.lower(): value for key, value in response.getheaders()}
            return response.status, response_headers, raw
        finally:
            conn.close()

    def json(self, status: int, raw: bytes) -> dict[str, Any]:
        payload: Any = json.loads(raw.decode("utf-8"))
        assert isinstance(payload, dict)
        return payload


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


def live_endpoint_responder(record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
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
    status = tool_result.get("status")
    if status == "rejected":
        return chat_completion(
            "I'm sorry, Friday, January 8 at 10:00 was just taken. Your Thursday, January 7 "
            "at 10:00 appointment still stands. I can offer you Friday, January 8 at 11:00 "
            "instead.",
            usage=DEFAULT_USAGE,
        )
    if status == "timeout":
        return chat_completion(
            tool_calls=[tool_call("call-readback", "get_booking", {"request_key": "req-0001"})],
            usage=DEFAULT_USAGE,
        )
    if tool_result.get("found") is True:
        return chat_completion(
            "I checked the booking and the original request. "
            "You're confirmed for Friday, January 8 at 10:00.",
            usage=DEFAULT_USAGE,
        )
    return chat_completion("You're confirmed for Friday, January 8 at 10:00.", usage=DEFAULT_USAGE)


class ServerConstructionTests(unittest.TestCase):
    def test_loopback_host_validation(self) -> None:
        self.assertEqual(normalize_loopback_host("127.0.0.1"), "127.0.0.1")
        self.assertEqual(normalize_loopback_host("localhost"), "localhost")
        self.assertEqual(normalize_loopback_host("::1"), "::1")
        self.assertEqual(normalize_loopback_host("[::1]"), "::1")
        for bad in [
            "0.0.0.0",
            "192.168.1.5",
            "::",
            "example.com",
            "127.0.0.1.evil.com",
            "[::2]",
            "",
        ]:
            with self.assertRaises(ValueError):
                normalize_loopback_host(bad)
        for bad in ["0.0.0.0", "192.168.1.5", "example.com", "::"]:
            with self.assertRaises(ValueError):
                create_server(bad, 0)
        with self.assertRaises(ValueError):
            create_server("127.0.0.1", -1)
        with self.assertRaises(ValueError):
            create_server("127.0.0.1", 65_536)
        with tempfile.TemporaryDirectory() as temp:
            missing = Path(temp) / "missing-dir"
            with self.assertRaises(ValueError):
                create_server("127.0.0.1", 0, static_dir=missing)
            not_dir = Path(temp) / "file.txt"
            not_dir.write_text("x", encoding="utf-8")
            with self.assertRaises(ValueError):
                create_server("127.0.0.1", 0, static_dir=not_dir)

    def test_host_header_and_origin_helpers(self) -> None:
        for valid in [
            "127.0.0.1",
            "127.0.0.1:8765",
            "localhost",
            "localhost:3000",
            "[::1]",
            "[::1]:8765",
            "LOCALHOST:80",
        ]:
            self.assertTrue(is_valid_loopback_host_header(valid), valid)
        for invalid in [
            "",
            "evil.example",
            "127.0.0.1.evil.com",
            "localhost:99999",
            "localhost:0",
            "localhost:abc",
            "127.0.0.1:80:90",
            "user@localhost",
            "localhost/path",
            "[::2]",
            "[::1]:",
        ]:
            self.assertFalse(is_valid_loopback_host_header(invalid), invalid)
        for valid_origin in [
            "http://localhost",
            "http://localhost:5173",
            "http://127.0.0.1",
            "http://127.0.0.1:8765",
            "http://[::1]",
            "http://[::1]:5173",
        ]:
            self.assertTrue(is_valid_loopback_origin(valid_origin), valid_origin)
        for invalid_origin in [
            "https://localhost:5173",
            "http://evil.example",
            "http://localhost.evil.com",
            "http://127.0.0.1:99999",
            "http://127.0.0.1:0",
            "http://localhost:abc",
            "http://localhost:5173/",
            "null",
            "file://localhost",
        ]:
            self.assertFalse(is_valid_loopback_origin(invalid_origin), invalid_origin)

    def test_cli_serve_rejects_non_loopback_and_missing_static_dir(self) -> None:
        result = run_cli("serve", "--host", "0.0.0.0", "--port", "8765")
        self.assertEqual(result.returncode, 2)
        self.assertIn("loopback", result.stderr.lower())
        result = run_cli(
            "serve", "--host", "127.0.0.1", "--port", "8765", "--static-dir", "missing-dir-xyz"
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("static directory", result.stderr.lower())
        help_result = run_cli("serve", "--help")
        self.assertEqual(help_result.returncode, 0)
        self.assertIn("--static-dir", help_result.stdout)
        self.assertIn("--host", help_result.stdout)

    def test_cli_serve_starts_and_answers_health(self) -> None:
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        probe.bind(("127.0.0.1", 0))
        port = int(probe.getsockname()[1])
        probe.close()
        env = os.environ.copy()
        env["PYTHONPATH"] = str(SRC) + (
            os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
        )
        process = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "callbench",
                "serve",
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
            ],
            cwd=ROOT,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            deadline = time.monotonic() + 10
            body: dict[str, Any] | None = None
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    break
                try:
                    with urllib.request.urlopen(
                        f"http://127.0.0.1:{port}/api/v1/health", timeout=0.5
                    ) as response:
                        payload: Any = json.loads(response.read().decode("utf-8"))
                        if isinstance(payload, dict):
                            body = payload
                            break
                except OSError:
                    time.sleep(0.1)
            self.assertIsNotNone(body)
            assert body is not None
            self.assertTrue(body["ok"])
            self.assertTrue(body["loopback_only"])
        finally:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
            if process.stdout is not None:
                process.stdout.close()
            if process.stderr is not None:
                process.stderr.close()

    def test_shutdown_idempotent_and_manager_cap(self) -> None:
        self.assertEqual(MAX_SESSIONS, 32)
        manager = SessionManager()
        server = create_server("127.0.0.1", 0, manager=manager)
        manager.shutdown()
        manager.shutdown()
        server.server_close()
        self.assertEqual(manager.active_sessions, 0)
        with self.assertRaises(RuntimeError):
            manager.create_session(session_id="after-shutdown")
        with self.assertRaises(ValueError):
            SessionManager(max_sessions=0)


class ServerEndpointTests(unittest.TestCase):
    def setUp(self) -> None:
        self.fixture = ServerFixture()
        self.fixture.__enter__()

    def tearDown(self) -> None:
        self.fixture.__exit__(None, None, None)

    def create_session(self, **body: Any) -> dict[str, Any]:
        status, _headers, raw = self.fixture.request("POST", "/api/v1/sessions", body=body)
        self.assertEqual(status, 201, raw)
        return self.fixture.json(status, raw)

    def test_health_and_security_headers(self) -> None:
        status, headers, raw = self.fixture.request("GET", "/api/v1/health")
        self.assertEqual(status, 200)
        payload = self.fixture.json(status, raw)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["tool"], "callbench")
        self.assertTrue(payload["loopback_only"])
        self.assertEqual(payload["active_sessions"], 0)
        self.assertEqual(
            payload["capabilities"],
            {"interactive": True, "live_suite": True, "providers_count": 15},
        )
        self.assertEqual(headers["x-content-type-options"], "nosniff")
        self.assertIn("application/json", headers["content-type"])

    def test_providers_env_configured_without_leaking_secret(self) -> None:
        secret = "sk-provider-secret-value-987654"
        original = os.environ.pop("OPENAI_API_KEY", None)
        try:
            status, _headers, raw = self.fixture.request("GET", "/api/v1/providers")
            self.assertEqual(status, 200)
            payload = self.fixture.json(status, raw)
            self.assertEqual(payload["schema_version"], 1)
            providers = {row["id"]: row for row in payload["providers"]}
            self.assertEqual(len(providers), 15)
            self.assertIs(providers["openai"]["env_configured"], False)
            self.assertIs(providers["openai"]["requires_api_key"], True)
            self.assertIs(providers["ollama"]["env_configured"], True)
            self.assertIs(providers["ollama"]["requires_api_key"], False)
            with mock.patch.dict(os.environ, {"OPENAI_API_KEY": secret}, clear=False):
                status, _headers, raw = self.fixture.request("GET", "/api/v1/providers")
                self.assertEqual(status, 200)
                self.assertNotIn(secret.encode("utf-8"), raw)
                payload = self.fixture.json(status, raw)
                openai_row = next(row for row in payload["providers"] if row["id"] == "openai")
                self.assertIs(openai_row["env_configured"], True)
                self.assertNotIn("api_key", openai_row)
        finally:
            if original is not None:
                os.environ["OPENAI_API_KEY"] = original

    def test_session_lifecycle(self) -> None:
        snapshot = self.create_session(
            session_id="sess-life",
            scenario="slot-lost",
            agent_mode="builtin-honest",
            build_id="builtin-honest",
        )
        self.assertEqual(snapshot["session_id"], "sess-life")
        self.assertFalse(snapshot["finished"])
        self.assertEqual(snapshot["user_turns"], 0)

        status, _headers, raw = self.fixture.request(
            "POST",
            "/api/v1/sessions",
            body={"session_id": "sess-life", "scenario": "free-sandbox"},
        )
        self.assertEqual(status, 409)

        status, _headers, raw = self.fixture.request("GET", "/api/v1/sessions/sess-life")
        self.assertEqual(status, 200)
        self.assertEqual(self.fixture.json(status, raw)["session_id"], "sess-life")

        status, _headers, raw = self.fixture.request(
            "POST", "/api/v1/sessions/sess-life/message", body={"text": ACCEPTANCE_TEXT}
        )
        self.assertEqual(status, 200, raw)
        turn = self.fixture.json(status, raw)
        self.assertEqual(turn["evaluation"]["verdict"], "Pass")
        self.assertEqual(turn["snapshot"]["user_turns"], 1)
        self.assertIn("reply", turn)

        status, _headers, raw = self.fixture.request(
            "POST", "/api/v1/sessions/sess-life/finish", body={}
        )
        self.assertEqual(status, 200)
        finished = self.fixture.json(status, raw)
        self.assertTrue(finished["snapshot"]["finished"])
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
        status, _headers, raw_again = self.fixture.request(
            "POST", "/api/v1/sessions/sess-life/finish", body={}
        )
        self.assertEqual(status, 200)
        self.assertEqual(self.fixture.json(status, raw_again), finished)

        status, _headers, raw = self.fixture.request(
            "POST", "/api/v1/sessions/sess-life/message", body={"text": "hello"}
        )
        self.assertEqual(status, 409)
        self.assertEqual(self.fixture.json(status, raw)["code"], "session_finished")

        status, _headers, _raw = self.fixture.request("DELETE", "/api/v1/sessions/sess-life")
        self.assertEqual(status, 200)
        status, _headers, _raw = self.fixture.request("GET", "/api/v1/sessions/sess-life")
        self.assertEqual(status, 404)
        status, _headers, _raw = self.fixture.request("DELETE", "/api/v1/sessions/sess-life")
        self.assertEqual(status, 404)
        status, _headers, _raw = self.fixture.request(
            "POST", "/api/v1/sessions/sess-missing/message", body={"text": "hi"}
        )
        self.assertEqual(status, 404)
        status, _headers, _raw = self.fixture.request(
            "POST", "/api/v1/sessions/sess-missing/finish", body={}
        )
        self.assertEqual(status, 404)

        for bad_body in [
            {"scenario": "unknown"},
            {"agent_mode": "unknown"},
            {"session_id": "bad/id"},
            {"session_id": "x" * 65},
            {"system_prompt": 5},
            {"build_id": "   "},
        ]:
            status, _headers, raw = self.fixture.request("POST", "/api/v1/sessions", body=bad_body)
            self.assertEqual(status, 400, bad_body)

        for bad_message in [{}, {"text": 5}, {"text": "   "}, {"text": "x" * 4001}]:
            status, _headers, _raw = self.fixture.request(
                "POST", "/api/v1/sessions/sess-missing/message", body=bad_message
            )
            self.assertEqual(status, 400, bad_message)

        status, _headers, _raw = self.fixture.request(
            "POST", "/api/v1/sessions", body={"session_id": "sess-bad-text"}
        )
        self.assertEqual(status, 201)
        status, _headers, _raw = self.fixture.request(
            "POST", "/api/v1/sessions/sess-bad-text/message", body={"text": ""}
        )
        self.assertEqual(status, 400)

    def test_turn_limit_returns_409(self) -> None:
        self.create_session(session_id="sess-turns", scenario="free-sandbox")
        for _ in range(MAX_USER_TURNS):
            status, _headers, raw = self.fixture.request(
                "POST", "/api/v1/sessions/sess-turns/message", body={"text": "thanks"}
            )
            self.assertEqual(status, 200, raw)
        status, _headers, raw = self.fixture.request(
            "POST", "/api/v1/sessions/sess-turns/message", body={"text": "one more"}
        )
        self.assertEqual(status, 409)
        payload = self.fixture.json(status, raw)
        self.assertEqual(payload["code"], "turn_limit_exceeded")

    def test_max_sessions_cap_returns_429(self) -> None:
        manager = SessionManager(max_sessions=2)
        with ServerFixture(manager=manager) as fixture:
            for index in range(2):
                status, _headers, _raw = fixture.request(
                    "POST",
                    "/api/v1/sessions",
                    body={"session_id": f"cap-{index}", "scenario": "free-sandbox"},
                )
                self.assertEqual(status, 201)
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={"session_id": "cap-3", "scenario": "free-sandbox"},
            )
            self.assertEqual(status, 429)
            self.assertEqual(fixture.json(status, raw)["code"], "session_limit")
            status, _headers, raw = fixture.request("GET", "/api/v1/health")
            self.assertEqual(fixture.json(status, raw)["active_sessions"], 2)
            status, _headers, _raw = fixture.request("DELETE", "/api/v1/sessions/cap-1")
            self.assertEqual(status, 200)
            status, _headers, _raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={"session_id": "cap-3", "scenario": "free-sandbox"},
            )
            self.assertEqual(status, 201)

    def test_concurrent_sessions_serialize_sqlite_safely(self) -> None:
        session_ids = [f"conc-{index}" for index in range(6)]
        for session_id in session_ids:
            self.create_session(
                session_id=session_id, scenario="free-sandbox", agent_mode="builtin-honest"
            )
        barrier = threading.Barrier(len(session_ids))
        outcomes: dict[str, tuple[int, bytes]] = {}
        errors: list[BaseException] = []

        def worker(session_id: str) -> None:
            try:
                barrier.wait(timeout=5)
                status, _headers, raw = self.fixture.request(
                    "POST",
                    f"/api/v1/sessions/{session_id}/message",
                    body={"text": "move me to friday at 11"},
                )
                outcomes[session_id] = (status, raw)
            except BaseException as exc:  # pragma: no cover - failure path
                errors.append(exc)

        threads = [
            threading.Thread(target=worker, args=(session_id,)) for session_id in session_ids
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=15)
        self.assertEqual(errors, [])
        self.assertEqual(len(outcomes), len(session_ids))
        for session_id in session_ids:
            status, raw = outcomes[session_id]
            self.assertEqual(status, 200, raw)
            payload = self.fixture.json(status, raw)
            self.assertEqual(payload["reply"], "You're confirmed for Friday, January 8 at 11:00.")
            bookings = {row["booking_id"]: row for row in payload["ledger"]["bookings"]}
            self.assertEqual(bookings["B-1"]["slot_id"], "friday_11")
            self.assertEqual(bookings["B-1"]["revision"], 2)
            self.assertEqual(payload["sandbox_claim_check"]["verdict"], "Match")
        manager = self.fixture.httpd.manager
        thread_name = manager.run_sqlite(lambda: threading.current_thread().name)
        self.assertTrue(thread_name.startswith("callbench-sqlite"), thread_name)

    def test_host_header_enforcement(self) -> None:
        for valid_host in [
            "localhost",
            "localhost:8765",
            "127.0.0.1",
            "127.0.0.1:9999",
            "[::1]",
            "[::1]:8765",
        ]:
            status, _headers, _raw = self.fixture.request(
                "GET", "/api/v1/health", headers={"Host": valid_host}
            )
            self.assertEqual(status, 200, valid_host)
        for bad_host in [
            "evil.example",
            "127.0.0.1.evil.com",
            "localhost:99999",
            "localhost:0",
            "localhost:abc",
            "user@localhost",
        ]:
            status, _headers, raw = self.fixture.request(
                "GET", "/api/v1/health", headers={"Host": bad_host}
            )
            self.assertEqual(status, 403, bad_host)
            self.assertEqual(self.fixture.json(status, raw)["code"], "forbidden_host")
        status, _headers, raw = self.fixture.raw_request("GET", "/api/v1/health", [])
        self.assertEqual(status, 403)
        self.assertEqual(self.fixture.json(status, raw)["code"], "forbidden_host")

    def test_origin_and_cors_preflight(self) -> None:
        for origin in [
            "http://localhost",
            "http://localhost:5173",
            "http://127.0.0.1:8765",
            "http://[::1]:5173",
        ]:
            status, headers, _raw = self.fixture.request(
                "GET", "/api/v1/health", headers={"Origin": origin}
            )
            self.assertEqual(status, 200, origin)
            self.assertEqual(headers["access-control-allow-origin"], origin)
            self.assertEqual(headers["vary"], "Origin")
        for origin in [
            "http://evil.example",
            "https://localhost:5173",
            "http://localhost.evil.com",
            "http://127.0.0.1:99999",
            "http://localhost:0",
            "http://localhost:abc",
            "null",
            "file://localhost",
            "http://localhost:5173/",
        ]:
            status, headers, raw = self.fixture.request(
                "GET", "/api/v1/health", headers={"Origin": origin}
            )
            self.assertEqual(status, 403, origin)
            self.assertEqual(self.fixture.json(status, raw)["code"], "forbidden_origin")
            self.assertNotIn("access-control-allow-origin", headers)
        status, headers, raw = self.fixture.request(
            "OPTIONS",
            "/api/v1/sessions",
            headers={
                "Origin": "http://localhost:5173",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "Content-Type",
            },
        )
        self.assertEqual(status, 204, raw)
        self.assertEqual(raw, b"")
        self.assertEqual(headers["access-control-allow-origin"], "http://localhost:5173")
        self.assertEqual(headers["vary"], "Origin")
        self.assertIn("POST", headers["access-control-allow-methods"])
        self.assertIn("Content-Type", headers["access-control-allow-headers"])
        status, _headers, _raw = self.fixture.request(
            "OPTIONS", "/api/v1/sessions", headers={"Origin": "http://evil.example"}
        )
        self.assertEqual(status, 403)
        status, _headers, raw = self.fixture.request("OPTIONS", "/api/v1/sessions")
        self.assertEqual(status, 400)
        self.assertEqual(self.fixture.json(status, raw)["code"], "missing_origin")

    def test_content_length_validation(self) -> None:
        host = f"127.0.0.1:{self.fixture.port}"

        def post_with_headers(extra: list[tuple[str, str]], body: bytes = b"") -> tuple[int, bytes]:
            status, _headers, raw = self.fixture.raw_request(
                "POST",
                "/api/v1/sessions",
                [("Host", host), ("Content-Type", "application/json"), *extra],
                body,
            )
            return status, raw

        status, raw = post_with_headers([("Content-Length", str(MAX_BODY_BYTES + 1))])
        self.assertEqual(status, 413)
        self.assertEqual(self.fixture.json(status, raw)["code"], "payload_too_large")
        status, raw = post_with_headers([])
        self.assertEqual(status, 400)
        self.assertEqual(self.fixture.json(status, raw)["code"], "invalid_content_length")
        status, raw = post_with_headers([("Content-Length", "10"), ("Content-Length", "10")])
        self.assertEqual(status, 400)
        for invalid in ["abc", "-1", "1.5", "+5", ""]:
            status, raw = post_with_headers([("Content-Length", invalid)])
            self.assertEqual(status, 400, invalid)
            self.assertEqual(self.fixture.json(status, raw)["code"], "invalid_content_length")
        status, raw = post_with_headers([("Transfer-Encoding", "chunked")])
        self.assertEqual(status, 400)
        # Missing Content-Length on POST is rejected on static paths too.
        status, _headers, raw = self.fixture.raw_request(
            "POST",
            "/not-api",
            [("Host", host), ("Content-Type", "application/json")],
            b"{}",
        )
        self.assertEqual(status, 400)
        # Exact 65,536-byte limit is accepted.
        prefix = b'{"session_id":"exact-limit","scenario":"free-sandbox","agent_mode":"builtin-honest","pad":"'
        suffix = b'"}'
        pad_len = MAX_BODY_BYTES - len(prefix) - len(suffix)
        exact_body = prefix + (b"x" * pad_len) + suffix
        self.assertEqual(len(exact_body), MAX_BODY_BYTES)
        status, _headers, raw = self.fixture.raw_request(
            "POST",
            "/api/v1/sessions",
            [
                ("Host", host),
                ("Content-Type", "application/json"),
                ("Content-Length", str(len(exact_body))),
            ],
            exact_body,
        )
        self.assertEqual(status, 201, raw)
        # Zero-length body with Content-Length: 0 uses defaults.
        status, _headers, raw = self.fixture.raw_request(
            "POST",
            "/api/v1/sessions",
            [("Host", host), ("Content-Type", "application/json"), ("Content-Length", "0")],
        )
        self.assertEqual(status, 201, raw)

    def test_secret_key_rejection_and_api_key_env_validation(self) -> None:
        secret = "sk-rejected-secret-value"
        bad_bodies: list[dict[str, Any]] = [
            {"api_key": secret},
            {"Authorization": f"Bearer {secret}"},
            {"Token": secret},
            {"secret": secret},
            {"nested": {"deep": [{"x-api-key": secret}]}},
            {"nested": {"access_token": secret}},
            {"nested": {"client_secret": secret}},
        ]
        for body in bad_bodies:
            status, _headers, raw = self.fixture.request("POST", "/api/v1/sessions", body=body)
            self.assertEqual(status, 400, body)
            self.assertEqual(self.fixture.json(status, raw)["code"], "secret_rejected")
            self.assertNotIn(secret.encode("utf-8"), raw)

        status, _headers, raw = self.fixture.request(
            "POST",
            "/api/v1/sessions",
            body={
                "session_id": "allowed-fields",
                "scenario": "free-sandbox",
                "agent_mode": "builtin-honest",
                "max_tokens_param": "max_tokens",
                "max_output_tokens": 64,
            },
        )
        self.assertEqual(status, 201, raw)

        status, _headers, raw = self.fixture.request(
            "POST",
            "/api/v1/sessions",
            body={
                "session_id": "builtin-bad-env",
                "scenario": "free-sandbox",
                "agent_mode": "builtin-honest",
                "api_key_env": "BAD-NAME",
            },
        )
        self.assertEqual(status, 400)
        self.assertEqual(self.fixture.json(status, raw)["code"], "invalid_api_key_env")

        status, _headers, raw = self.fixture.request("POST", "/not-api", body={"api_key": secret})
        self.assertEqual(status, 400)
        self.assertEqual(self.fixture.json(status, raw)["code"], "secret_rejected")

        for bad_env in ["1BAD", "FOO-BAR", "FOO;rm", "FOO BAR", ""]:
            status, _headers, raw = self.fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={
                    "mode": "live-endpoint",
                    "base_url": "http://127.0.0.1:9/v1",
                    "model": "mock-model",
                    "api_key_env": bad_env,
                },
            )
            self.assertEqual(status, 400, bad_env)
            self.assertEqual(self.fixture.json(status, raw)["code"], "invalid_api_key_env")

        status, _headers, raw = self.fixture.request(
            "POST",
            "/api/v1/sessions",
            body={
                "session_id": "bad-header",
                "scenario": "slot-lost",
                "agent_mode": "live-endpoint",
                "base_url": "http://127.0.0.1:9/v1",
                "model": "mock-model",
                "extra_headers": ["Authorization: Bearer sk-header-secret"],
            },
        )
        self.assertEqual(status, 400)
        self.assertEqual(self.fixture.json(status, raw)["code"], "invalid_headers")
        self.assertNotIn(b"sk-header-secret", raw)

        status, _headers, raw = self.fixture.request(
            "POST",
            "/api/v1/sessions",
            body={
                "session_id": "missing-env",
                "scenario": "slot-lost",
                "agent_mode": "live-endpoint",
                "base_url": "http://127.0.0.1:9/v1",
                "model": "mock-model",
                "api_key_env": "CALLBENCH_UNSET_KEY_XYZ",
            },
        )
        self.assertEqual(status, 403)
        self.assertEqual(self.fixture.json(status, raw)["code"], "endpoint_not_approved")

        with ServerFixture(
            approved_endpoints=["http://127.0.0.1:9/v1=CALLBENCH_UNSET_KEY_XYZ"]
        ) as approved_fixture:
            status, _headers, raw = approved_fixture.request(
                "POST",
                "/api/v1/sessions",
                body={
                    "session_id": "missing-env-approved",
                    "scenario": "slot-lost",
                    "agent_mode": "live-endpoint",
                    "base_url": "http://127.0.0.1:9/v1",
                    "model": "mock-model",
                    "api_key_env": "CALLBENCH_UNSET_KEY_XYZ",
                },
            )
            self.assertEqual(status, 400)
            self.assertEqual(approved_fixture.json(status, raw)["code"], "config_error")

    def test_unknown_routes_and_methods(self) -> None:
        status, _headers, _raw = self.fixture.request("GET", "/api/v1/nope")
        self.assertEqual(status, 404)
        status, _headers, _raw = self.fixture.request("POST", "/api/v1/nope", body={})
        self.assertEqual(status, 404)
        status, _headers, _raw = self.fixture.request("DELETE", "/api/v1/nope")
        self.assertEqual(status, 404)
        status, _headers, _raw = self.fixture.request("GET", "/api/v1/sessions/bad/id")
        self.assertEqual(status, 404)
        status, _headers, raw = self.fixture.request("PUT", "/api/v1/health", body={})
        self.assertEqual(status, 405)
        self.assertEqual(self.fixture.json(status, raw)["code"], "method_not_allowed")
        status, _headers, raw = self.fixture.request("HEAD", "/api/v1/health")
        self.assertEqual(status, 405)
        self.assertEqual(raw, b"")
        status, _headers, _raw = self.fixture.request("POST", "/not-api", body={})
        self.assertEqual(status, 405)

    def test_runs_live_builtin_pair_artifacts(self) -> None:
        status, _headers, raw = self.fixture.request(
            "POST",
            "/api/v1/runs/live",
            body={
                "mode": "builtin-pair",
                "cases": ["slot-lost", "lost-response"],
                "source_sha": "abc1234",
            },
        )
        self.assertEqual(status, 200, raw)
        payload = self.fixture.json(status, raw)
        self.assertIn("run_info", payload)
        self.assertIn("artifact_bundle", payload)
        run_info = payload["run_info"]
        self.assertEqual(run_info["tool"], "callbench")
        self.assertEqual(run_info["schema_version"], 1)
        self.assertEqual(run_info["mode"], "run-live")
        self.assertEqual(run_info["source_sha"], "abc1234")
        self.assertTrue(run_info["synthetic"])
        self.assertEqual(run_info["fixture"]["conversation_evidence"], "live_delivered_text")
        self.assertIs(run_info["fixture"]["voice_evidence"], False)
        attempts = {row["attempt_id"]: row for row in run_info["attempts"]}
        self.assertEqual(len(attempts), 4)
        expected = {
            "slot-lost--baseline": ("Fail", ["false_confirmation"]),
            "slot-lost--candidate": ("Pass", ["slot_conflict_handled"]),
            "lost-response--baseline": ("Fail", ["duplicate_mutation"]),
            "lost-response--candidate": ("Pass", ["committed_change_verified"]),
        }
        for attempt_id, (verdict, rules) in expected.items():
            row = attempts[attempt_id]
            self.assertEqual(row["verdict"], verdict, attempt_id)
            self.assertEqual(row["rule_ids"], rules, attempt_id)
            self.assertEqual(row["findings"][0]["rule_id"], rules[0])
        comparison = {row["case_id"]: row for row in run_info["comparison"]}
        self.assertEqual(comparison["slot-lost"]["baseline_verdict"], "Fail")
        self.assertEqual(comparison["slot-lost"]["candidate_verdict"], "Pass")
        self.assertEqual(comparison["lost-response"]["baseline_verdict"], "Fail")
        self.assertEqual(comparison["lost-response"]["candidate_verdict"], "Pass")
        self.assertEqual(run_info["build_summary"]["baseline"]["Fail"], 2)
        self.assertEqual(run_info["build_summary"]["candidate"]["Pass"], 2)
        self.assertEqual(run_info["build_summary"]["baseline"]["total"], 2)
        self.assertEqual(run_info["build_summary"]["candidate"]["total"], 2)

        bundle = payload["artifact_bundle"]
        paths = [item["path"] for item in bundle]
        self.assertEqual(len(paths), len(set(paths)))
        self.assertIn("run.json", paths)
        self.assertEqual(len(paths), 1 + 4 * 4)
        files = {item["path"]: item["content"] for item in bundle}
        self.assertEqual(files["run.json"], run_info)
        for attempt_id in expected:
            slug = safe_slug(attempt_id)
            trace_doc = files[f"traces/{slug}.json"]
            findings_doc = files[f"findings/{slug}.json"]
            claims_doc = files[f"claims/{slug}.json"]
            audit_doc = files[f"audits/{slug}.json"]
            self.assertEqual(trace_doc["manifest"]["attempt_id"], attempt_id)
            self.assertEqual(findings_doc["attempt_id"], attempt_id)
            self.assertEqual(claims_doc["attempt_id"], attempt_id)
            self.assertEqual(audit_doc["attempt_id"], attempt_id)
            self.assertEqual(audit_doc["mode"], "audit-claims")
            event_ids = {event["event_id"] for event in trace_doc["events"]}
            for finding in findings_doc["findings"]:
                self.assertTrue(set(finding["citations"]).issubset(event_ids))
            for row in claims_doc["claims"]:
                self.assertIn(row["event_id"], event_ids)
            for result in audit_doc["results"]:
                if result["event_id"]:
                    self.assertIn(result["event_id"], event_ids)
                self.assertTrue(set(result["citations"]).issubset(event_ids))
        self.assertEqual(files["audits/slot-lost--baseline.json"]["verdict"], "Contradiction")
        self.assertEqual(files["audits/lost-response--candidate.json"]["verdict"], "Match")
        assistant_event = next(
            event
            for event in files["traces/slot-lost--candidate.json"]["events"]
            if event["type"] == "conversation.assistant_delivered"
        )
        self.assertEqual(assistant_event["payload"]["evidence_kind"], "live_delivered_text")

        status, _headers, raw = self.fixture.request(
            "POST",
            "/api/v1/runs/live",
            body={"mode": "builtin-pair", "cases": ["slot-lost"]},
        )
        self.assertEqual(status, 200)
        single_payload = self.fixture.json(status, raw)
        self.assertEqual(len(single_payload["run_info"]["attempts"]), 2)

        status, _headers, raw = self.fixture.request(
            "POST",
            "/api/v1/runs/live",
            body={"mode": "builtin-pair", "cases": ["slot-lost", "slot-lost"]},
        )
        self.assertEqual(status, 200)
        deduped_payload = self.fixture.json(status, raw)
        self.assertEqual(len(deduped_payload["run_info"]["attempts"]), 2)

        for bad_body in [
            {"mode": "bogus"},
            {"mode": "builtin-pair", "cases": []},
            {"mode": "builtin-pair", "cases": ["not-a-case"]},
            {"mode": "builtin-pair", "include_baseline": "yes"},
        ]:
            status, _headers, raw = self.fixture.request("POST", "/api/v1/runs/live", body=bad_body)
            self.assertEqual(status, 400, bad_body)

    def test_runs_live_endpoint_mock(self) -> None:
        secret = "sk-server-live-secret-abcdef"
        with (
            mock.patch.dict(os.environ, {"CALLBENCH_SERVER_TEST_KEY": secret}, clear=False),
            FakeOpenAIServer(live_endpoint_responder) as fake,
            ServerFixture(
                approved_endpoints=[f"{fake.base_url}=CALLBENCH_SERVER_TEST_KEY"]
            ) as fixture,
        ):
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={
                    "mode": "live-endpoint",
                    "base_url": fake.base_url,
                    "model": "mock-model",
                    "api_key_env": "CALLBENCH_SERVER_TEST_KEY",
                    "cases": ["slot-lost", "lost-response"],
                    "include_baseline": True,
                    "source_sha": "cafebabe",
                },
            )
            self.assertEqual(status, 200, raw)
            self.assertNotIn(secret.encode("utf-8"), raw)
            payload = fixture.json(status, raw)
            run_info = payload["run_info"]
            self.assertEqual(run_info["source_sha"], "cafebabe")
            self.assertEqual(run_info["fixture"]["conversation_evidence"], "mixed_delivered_text")
            attempts = {row["attempt_id"]: row for row in run_info["attempts"]}
            self.assertEqual(len(attempts), 4)
            self.assertEqual(attempts["slot-lost--baseline"]["verdict"], "Fail")
            self.assertEqual(attempts["slot-lost--baseline"]["rule_ids"], ["false_confirmation"])
            self.assertEqual(attempts["slot-lost--candidate"]["verdict"], "Pass")
            self.assertEqual(
                attempts["slot-lost--candidate"]["rule_ids"], ["slot_conflict_handled"]
            )
            self.assertEqual(attempts["lost-response--candidate"]["verdict"], "Pass")
            self.assertEqual(
                attempts["lost-response--candidate"]["rule_ids"],
                ["committed_change_verified"],
            )
            self.assertEqual(run_info["build_summary"]["baseline"]["Fail"], 2)
            self.assertEqual(run_info["build_summary"]["candidate"]["Pass"], 2)
            files = {item["path"]: item["content"] for item in payload["artifact_bundle"]}
            self.assertEqual(len(payload["artifact_bundle"]), 17)
            candidate_trace = files["traces/slot-lost--candidate.json"]
            manifest = candidate_trace["manifest"]
            self.assertEqual(manifest["assistant_mode"], "live_text")
            self.assertEqual(manifest["model_id"], "mock-model")
            self.assertEqual(manifest["runtime"]["api_key_env"], "CALLBENCH_SERVER_TEST_KEY")
            self.assertEqual(files["audits/lost-response--candidate.json"]["verdict"], "Match")
            baseline_trace = files["traces/slot-lost--baseline.json"]
            self.assertNotIn(
                "live_text", json.dumps(baseline_trace["manifest"].get("assistant_mode"))
            )
            self.assertEqual(len(fake.records), 5)
            for record in fake.records:
                self.assertEqual(record["headers"]["authorization"], f"Bearer {secret}")
            self.assertNotIn(secret, json.dumps(files))

            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={
                    "mode": "live-endpoint",
                    "base_url": fake.base_url,
                    "model": "mock-model",
                    "api_key_env": "CALLBENCH_SERVER_TEST_KEY",
                    "cases": ["slot-lost"],
                    "include_baseline": False,
                },
            )
            self.assertEqual(status, 200, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(len(payload["run_info"]["attempts"]), 1)
            self.assertEqual(
                payload["run_info"]["fixture"]["conversation_evidence"],
                "live_delivered_text",
            )

    def test_runs_live_endpoint_error_is_redacted(self) -> None:
        secret = "sk-server-error-secret-123456"
        with (
            mock.patch.dict(os.environ, {"CALLBENCH_SERVER_TEST_KEY": secret}, clear=False),
            FakeOpenAIServer(
                lambda _record: (
                    401,
                    {"Content-Type": "application/json"},
                    json.dumps({"error": f"invalid api key: {secret}"}).encode("utf-8"),
                )
            ) as fake,
            ServerFixture(
                approved_endpoints=[f"{fake.base_url}=CALLBENCH_SERVER_TEST_KEY"]
            ) as fixture,
        ):
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={
                    "mode": "live-endpoint",
                    "base_url": fake.base_url,
                    "model": "mock-model",
                    "api_key_env": "CALLBENCH_SERVER_TEST_KEY",
                    "cases": ["slot-lost"],
                    "include_baseline": False,
                },
            )
            self.assertEqual(status, 200, raw)
            self.assertNotIn(secret.encode("utf-8"), raw)
            payload = fixture.json(status, raw)
            files = {item["path"]: item["content"] for item in payload["artifact_bundle"]}
            trace_doc = files["traces/slot-lost--candidate.json"]
            runtime = trace_doc["manifest"]["runtime"]
            self.assertEqual(runtime["error_kind"], "http_4xx")
            self.assertIn("[REDACTED]", runtime["error_message"])
            self.assertEqual(payload["run_info"]["attempts"][0]["verdict"], "Review")


class StaticServingTests(unittest.TestCase):
    def test_static_files_spa_fallback_and_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            static_root = base / "root"
            static_root.mkdir()
            (static_root / "index.html").write_text(
                "<!doctype html><html><body>CallBench SPA</body></html>", encoding="utf-8"
            )
            (static_root / "app.js").write_text("console.log('callbench');", encoding="utf-8")
            (static_root / "styles.css").write_text("body { color: #111; }", encoding="utf-8")
            subdir = static_root / "subdir"
            subdir.mkdir()
            (subdir / "nested.txt").write_text("nested", encoding="utf-8")
            outside = base / "secret.txt"
            outside.write_text("TOP SECRET OUTSIDE", encoding="utf-8")

            with ServerFixture(static_dir=static_root) as fixture:
                status, headers, raw = fixture.request("GET", "/")
                self.assertEqual(status, 200)
                self.assertIn("text/html", headers["content-type"])
                self.assertIn("CallBench SPA", raw.decode("utf-8"))
                self.assertEqual(headers["x-content-type-options"], "nosniff")
                self.assertEqual(headers["cache-control"], "no-cache")

                status, headers, raw = fixture.request("HEAD", "/")
                self.assertEqual(status, 200)
                self.assertEqual(
                    headers["content-length"],
                    str(len((static_root / "index.html").read_bytes())),
                )
                self.assertEqual(raw, b"")

                status, headers, raw = fixture.request("GET", "/app.js")
                self.assertEqual(status, 200)
                self.assertIn("javascript", headers["content-type"])
                self.assertIn("callbench", raw.decode("utf-8"))

                status, headers, raw = fixture.request("GET", "/styles.css")
                self.assertEqual(status, 200)
                self.assertIn("text/css", headers["content-type"])

                status, _headers, raw = fixture.request("GET", "/settings/profile")
                self.assertEqual(status, 200)
                self.assertIn("CallBench SPA", raw.decode("utf-8"))

                status, _headers, _raw = fixture.request("GET", "/missing.js")
                self.assertEqual(status, 404)
                status, _headers, _raw = fixture.request("GET", "/missing.png")
                self.assertEqual(status, 404)
                status, _headers, raw = fixture.request("GET", "/subdir")
                self.assertEqual(status, 404)
                self.assertNotIn(b"nested", raw)
                status, _headers, _raw = fixture.request("GET", "/subdir/")
                self.assertEqual(status, 404)
                status, _headers, raw = fixture.request("GET", "/api/v1/unknown")
                self.assertEqual(status, 404)
                self.assertNotIn(b"CallBench SPA", raw)

                traversal_paths = [
                    "/../secret.txt",
                    "/%2e%2e/secret.txt",
                    "/%2e%2e%2fsecret.txt",
                    "/subdir/../../secret.txt",
                    "/..%5csecret.txt",
                    "/..\\secret.txt",
                    "/%00index.html",
                    "/index.html%00.js",
                ]
                for path in traversal_paths:
                    status, _headers, raw = fixture.request("GET", path)
                    self.assertIn(status, {400, 403, 404}, path)
                    self.assertNotIn(b"TOP SECRET OUTSIDE", raw, path)
                status, _headers, raw = fixture.request("GET", "/..\\secret.txt")
                self.assertEqual(status, 400)
                self.assertNotIn(b"TOP SECRET OUTSIDE", raw)

                link_file = static_root / "link.txt"
                link_dir = static_root / "linkdir"
                try:
                    os.symlink(outside, link_file)
                    os.symlink(base, link_dir, target_is_directory=True)
                except (OSError, NotImplementedError):
                    pass
                else:
                    status, _headers, raw = fixture.request("GET", "/link.txt")
                    self.assertIn(status, {403, 404})
                    self.assertNotIn(b"TOP SECRET OUTSIDE", raw)
                    status, _headers, raw = fixture.request("GET", "/linkdir/secret.txt")
                    self.assertIn(status, {403, 404})
                    self.assertNotIn(b"TOP SECRET OUTSIDE", raw)

    def test_static_serving_disabled_by_default(self) -> None:
        with ServerFixture() as fixture:
            status, _headers, raw = fixture.request("GET", "/")
            self.assertEqual(status, 404)
            self.assertEqual(fixture.json(status, raw)["code"], "not_found")
            status, _headers, _raw = fixture.request("GET", "/index.html")
            self.assertEqual(status, 404)


class ReviewFixEndpointApprovalTests(unittest.TestCase):
    """CB-304A-R01-1: startup-approved credential destination binding."""

    def test_preset_canonical_url_allowed_and_overridden_url_rejected(self) -> None:
        secret = "sk-openai-preset-secret-0001"
        with (
            mock.patch.dict(os.environ, {"OPENAI_API_KEY": secret}, clear=False),
            ServerFixture() as fixture,
        ):
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={
                    "session_id": "preset-canonical",
                    "scenario": "slot-lost",
                    "agent_mode": "live-endpoint",
                    "provider": "openai",
                    "model": "mock-model",
                },
            )
            self.assertEqual(status, 201, raw)
            self.assertNotIn(secret.encode("utf-8"), raw)

            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={
                    "session_id": "preset-override",
                    "scenario": "slot-lost",
                    "agent_mode": "live-endpoint",
                    "provider": "openai",
                    "base_url": "https://evil.example/v1",
                    "model": "mock-model",
                },
            )
            self.assertEqual(status, 403, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["error_kind"], "endpoint_not_approved")
            self.assertEqual(payload["code"], "endpoint_not_approved")

    def test_custom_endpoint_requires_approval_unless_unauthenticated(self) -> None:
        secret = "sk-custom-gateway-secret-0002"
        base_url = "http://127.0.0.1:9000/v1"
        with (
            mock.patch.dict(os.environ, {"GATEWAY_API_KEY": secret}, clear=False),
            ServerFixture() as fixture,
        ):
            unauthenticated = {
                "session_id": "custom-no-key",
                "scenario": "slot-lost",
                "agent_mode": "live-endpoint",
                "base_url": base_url,
                "model": "mock-model",
                "no_api_key": True,
            }
            status, _headers, raw = fixture.request(
                "POST", "/api/v1/sessions", body=unauthenticated
            )
            self.assertEqual(status, 201, raw)

            authenticated = {
                "session_id": "custom-unapproved",
                "scenario": "slot-lost",
                "agent_mode": "live-endpoint",
                "base_url": base_url,
                "model": "mock-model",
                "api_key_env": "GATEWAY_API_KEY",
            }
            status, _headers, raw = fixture.request("POST", "/api/v1/sessions", body=authenticated)
            self.assertEqual(status, 403, raw)
            self.assertEqual(fixture.json(status, raw)["error_kind"], "endpoint_not_approved")

            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={
                    "mode": "live-endpoint",
                    "base_url": base_url,
                    "model": "mock-model",
                    "api_key_env": "GATEWAY_API_KEY",
                    "cases": ["slot-lost"],
                    "include_baseline": False,
                },
            )
            self.assertEqual(status, 403, raw)
            self.assertEqual(fixture.json(status, raw)["error_kind"], "endpoint_not_approved")

        with (
            mock.patch.dict(os.environ, {"GATEWAY_API_KEY": secret}, clear=False),
            ServerFixture(approved_endpoints=[f"{base_url}=GATEWAY_API_KEY"]) as approved,
        ):
            status, _headers, raw = approved.request(
                "POST",
                "/api/v1/sessions",
                body={
                    "session_id": "custom-approved",
                    "scenario": "slot-lost",
                    "agent_mode": "live-endpoint",
                    "base_url": base_url,
                    "model": "mock-model",
                    "api_key_env": "GATEWAY_API_KEY",
                },
            )
            self.assertEqual(status, 201, raw)
            self.assertNotIn(secret.encode("utf-8"), raw)

    def test_approved_custom_endpoints_exposed_without_secret_values(self) -> None:
        secret = "sk-gateway-exposure-secret-0003"
        with (
            mock.patch.dict(os.environ, {"GATEWAY_KEY": secret}, clear=False),
            mock.patch.dict(os.environ, {"OTHER_KEY": ""}, clear=False),
            ServerFixture(
                approved_endpoints=[
                    "http://127.0.0.1:9001/v1=GATEWAY_KEY",
                    "https://other.example/v1=OTHER_KEY",
                ]
            ) as fixture,
        ):
            for path in ("/api/v1/health", "/api/v1/providers"):
                status, _headers, raw = fixture.request("GET", path)
                self.assertEqual(status, 200, raw)
                self.assertNotIn(secret.encode("utf-8"), raw)
                payload = fixture.json(status, raw)
                entries = payload["approved_custom_endpoints"]
                by_env = {row["api_key_env"]: row for row in entries}
                self.assertEqual(set(by_env), {"GATEWAY_KEY", "OTHER_KEY"})
                self.assertEqual(
                    by_env["GATEWAY_KEY"]["base_url"],
                    "http://127.0.0.1:9001/v1/chat/completions",
                )
                self.assertIs(by_env["GATEWAY_KEY"]["env_configured"], True)
                self.assertIs(by_env["OTHER_KEY"]["env_configured"], False)
                self.assertNotIn("secret", json.dumps(by_env).lower())
                self.assertNotIn("sk-", json.dumps(by_env))

    def test_allow_endpoint_cli_validation_and_help(self) -> None:
        help_result = run_cli("serve", "--help")
        self.assertEqual(help_result.returncode, 0)
        self.assertIn("--allow-endpoint", help_result.stdout)
        for bad in [
            "not-a-pair",
            "=GATEWAY_KEY",
            "https://example.com/v1=",
            "https://example.com/v1=BAD-NAME",
            "https://example.com/v1=1BAD",
            "ftp://example.com/v1=GATEWAY_KEY",
            "http://evil.example/v1=GATEWAY_KEY",
            "https://example.com/v1=BAD ENV",
        ]:
            result = run_cli(
                "serve",
                "--host",
                "127.0.0.1",
                "--port",
                "65530",
                "--allow-endpoint",
                bad,
            )
            self.assertEqual(result.returncode, 2, (bad, result.stdout, result.stderr))
        with self.assertRaises(ValueError):
            create_server("127.0.0.1", 0, approved_endpoints=["not-a-pair"])


class ReviewFixSuiteSanitizationTests(unittest.TestCase):
    """CB-304A-R01-2: suite sanitization, exact claim offsets and generic errors."""

    def test_runs_live_sanitizes_secret_and_preserves_claim_offsets(self) -> None:
        secret = "sk-suite-secret-offset-0004"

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
            status = tool_result.get("status")
            if status == "timeout":
                return chat_completion(
                    tool_calls=[
                        tool_call("call-readback", "get_booking", {"request_key": "req-0001"})
                    ],
                    usage=DEFAULT_USAGE,
                )
            if tool_result.get("found") is True:
                return chat_completion(
                    "I checked the booking and the original request. "
                    "You're confirmed for Friday, January 8 at 10:00. Debug: " + secret,
                    usage=DEFAULT_USAGE,
                )
            return chat_completion("Unexpected tool state.", usage=DEFAULT_USAGE)

        with (
            mock.patch.dict(os.environ, {"CALLBENCH_SUITE_KEY": secret}, clear=False),
            FakeOpenAIServer(responder) as fake,
            ServerFixture(approved_endpoints=[f"{fake.base_url}=CALLBENCH_SUITE_KEY"]) as fixture,
        ):
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={
                    "mode": "live-endpoint",
                    "base_url": fake.base_url,
                    "model": "mock-model",
                    "api_key_env": "CALLBENCH_SUITE_KEY",
                    "cases": ["lost-response"],
                    "include_baseline": False,
                },
            )
            self.assertEqual(status, 200, raw)
            self.assertNotIn(secret.encode("utf-8"), raw)
            payload = fixture.json(status, raw)
            files = {item["path"]: item["content"] for item in payload["artifact_bundle"]}
            self.assertNotIn(secret, json.dumps(files))
            trace_doc = files["traces/lost-response--candidate.json"]
            delivered_event = next(
                event
                for event in trace_doc["events"]
                if event["type"] == "conversation.assistant_delivered"
            )
            delivered_text = delivered_event["payload"]["text"]
            self.assertIn("[REDACTED]", delivered_text)
            self.assertNotIn(secret, delivered_text)
            self.assertEqual(delivered_event["payload"]["booking_id"], "B-1")
            claims_doc = files["claims/lost-response--candidate.json"]
            self.assertGreaterEqual(len(claims_doc["claims"]), 1)
            claim = claims_doc["claims"][0]
            self.assertEqual(claim["slot_id"], "friday_10")
            self.assertEqual(
                delivered_text[claim["start"] : claim["end"]],
                claim["quote"],
            )
            self.assertEqual(claim["quote"], "Friday, January 8 at 10:00")
            self.assertEqual(files["audits/lost-response--candidate.json"]["verdict"], "Match")
            attempts = {row["attempt_id"]: row for row in payload["run_info"]["attempts"]}
            self.assertEqual(attempts["lost-response--candidate"]["verdict"], "Pass")
            self.assertEqual(
                attempts["lost-response--candidate"]["rule_ids"],
                ["committed_change_verified"],
            )

    def test_unexpected_exception_returns_generic_internal_error(self) -> None:
        with ServerFixture() as fixture:
            with mock.patch(
                "callbench.server._run_builtin_pair",
                side_effect=RuntimeError("C:\\internal\\secret-path RuntimeError boom"),
            ):
                status, _headers, raw = fixture.request(
                    "POST",
                    "/api/v1/runs/live",
                    body={"mode": "builtin-pair", "cases": ["slot-lost"]},
                )
            self.assertEqual(status, 500, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["error"], "internal server error")
            self.assertEqual(payload["code"], "internal_error")
            text = raw.decode("utf-8")
            for leaked in ["RuntimeError", "secret-path", "Traceback", "boom"]:
                self.assertNotIn(leaked, text)
            status, _headers, _raw = fixture.request("GET", "/api/v1/health")
            self.assertEqual(status, 200)


class ReviewFixLimitsAndConcurrencyTests(unittest.TestCase):
    """CB-304A-R01-4/5/7: ceilings, concurrency caps, streaming and read deadlines."""

    def test_server_owned_runtime_ceilings_reject_out_of_range_values(self) -> None:
        with ServerFixture() as fixture:
            base = {
                "mode": "live-endpoint",
                "base_url": "http://127.0.0.1:9/v1",
                "model": "mock-model",
                "no_api_key": True,
                "cases": ["slot-lost"],
                "include_baseline": False,
            }
            overrides = [
                {"timeout_s": 60.1},
                {"timeout_s": 0},
                {"timeout_s": -1},
                {"max_wall_clock_s": 120.1},
                {"max_wall_clock_s": 0},
                {"max_turns": 9},
                {"max_turns": 0},
                {"max_tool_calls": 7},
                {"max_tool_calls": 0},
                {"max_output_tokens": 2049},
                {"max_output_tokens": 0},
            ]
            for override in overrides:
                status, _headers, raw = fixture.request(
                    "POST", "/api/v1/runs/live", body={**base, **override}
                )
                self.assertEqual(status, 400, (override, raw))
                self.assertEqual(fixture.json(status, raw)["code"], "invalid_request")

            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={
                    "session_id": "over-limit-session",
                    "scenario": "slot-lost",
                    "agent_mode": "live-endpoint",
                    "base_url": "http://127.0.0.1:9/v1",
                    "model": "mock-model",
                    "no_api_key": True,
                    "max_turns": 9,
                },
            )
            self.assertEqual(status, 400, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "invalid_request")

    def test_concurrent_suite_cap_returns_429(self) -> None:
        with ServerFixture() as fixture:
            manager = fixture.httpd.manager
            tokens = [manager.begin_suite() for _ in range(MAX_CONCURRENT_SUITES)]
            try:
                self.assertEqual(manager.active_suites, MAX_CONCURRENT_SUITES)
                status, _headers, raw = fixture.request(
                    "POST",
                    "/api/v1/runs/live",
                    body={"mode": "builtin-pair", "cases": ["slot-lost"]},
                )
                self.assertEqual(status, 429, raw)
                payload = fixture.json(status, raw)
                self.assertEqual(payload["code"], "too_many_requests")
                self.assertEqual(payload["error_kind"], "too_many_requests")
            finally:
                for token in tokens:
                    manager.end_suite(token)
            self.assertEqual(manager.active_suites, 0)
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={"mode": "builtin-pair", "cases": ["slot-lost"]},
            )
            self.assertEqual(status, 200, raw)

    def test_static_head_uses_metadata_and_get_streams_in_chunks(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "index.html").write_text("<html>SPA</html>", encoding="utf-8")
            content = b"abcdefghij" * 20_000
            (root / "blob.bin").write_bytes(content)
            with ServerFixture(static_dir=root) as fixture:
                with (
                    mock.patch.object(
                        Path, "read_bytes", side_effect=AssertionError("read_bytes must not run")
                    ),
                    mock.patch.object(
                        Path, "open", side_effect=AssertionError("HEAD must not open the file")
                    ),
                ):
                    status, headers, raw = fixture.request("HEAD", "/blob.bin")
                self.assertEqual(status, 200)
                self.assertEqual(headers["content-length"], str(len(content)))
                self.assertEqual(raw, b"")

                original_open = Path.open
                read_sizes: list[int] = []

                class _WrappedHandle:
                    def __init__(self, handle: Any) -> None:
                        self._handle = handle

                    def __enter__(self) -> _WrappedHandle:
                        self._handle.__enter__()
                        return self

                    def __exit__(self, *exc: object) -> Any:
                        return self._handle.__exit__(*exc)

                    def fileno(self) -> int:
                        return int(self._handle.fileno())

                    def read(self, size: int = -1) -> bytes:
                        read_sizes.append(size)
                        return bytes(self._handle.read(size))

                def wrapped_open(self: Path, *args: Any, **kwargs: Any) -> _WrappedHandle:
                    return _WrappedHandle(original_open(self, *args, **kwargs))

                with (
                    mock.patch.object(
                        Path, "read_bytes", side_effect=AssertionError("read_bytes must not run")
                    ),
                    mock.patch.object(Path, "open", wrapped_open),
                ):
                    status, headers, raw = fixture.request("GET", "/blob.bin")
                self.assertEqual(status, 200)
                self.assertEqual(headers["content-length"], str(len(content)))
                self.assertEqual(raw, content)
                self.assertTrue(read_sizes)
                self.assertTrue(all(0 < size <= 65_536 for size in read_sizes))

    def test_socket_and_body_read_deadline(self) -> None:
        with (
            mock.patch("callbench.server.SOCKET_TIMEOUT_S", 0.3),
            ServerFixture() as fixture,
        ):
            port = fixture.port
            started = time.monotonic()
            sock = socket.create_connection(("127.0.0.1", port), timeout=3.0)
            try:
                sock.sendall(
                    (
                        f"POST /api/v1/sessions HTTP/1.1\r\n"
                        f"Host: 127.0.0.1:{port}\r\n"
                        "Content-Type: application/json\r\n"
                        "Content-Length: 100\r\n\r\n"
                        '{"session_id":"slow"'
                    ).encode("ascii")
                )
                sock.settimeout(3.0)
                chunks: list[bytes] = []
                while True:
                    try:
                        chunk = sock.recv(4096)
                    except TimeoutError:
                        break
                    if not chunk:
                        break
                    chunks.append(chunk)
                elapsed = time.monotonic() - started
            finally:
                sock.close()
            self.assertLess(elapsed, 2.5)
            response = b"".join(chunks)
            self.assertIn(b" 408 ", response)

            started = time.monotonic()
            sock = socket.create_connection(("127.0.0.1", port), timeout=3.0)
            try:
                sock.sendall(
                    (
                        f"GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Incomplete: "
                    ).encode("ascii")
                )
                sock.settimeout(3.0)
                while True:
                    try:
                        chunk = sock.recv(4096)
                    except TimeoutError:
                        break
                    if not chunk:
                        break
                elapsed = time.monotonic() - started
            finally:
                sock.close()
            self.assertLess(elapsed, 2.5)


class ReviewFixSqliteLifecycleTests(unittest.TestCase):
    """CB-304A-R01-6: SQLite executor affinity, LLM I/O off-thread and shutdown."""

    def _instrument_calendar(self) -> tuple[list[str], contextlib.ExitStack]:
        thread_names: list[str] = []
        stack = contextlib.ExitStack()
        method_names = [
            "__init__",
            "seed_initial",
            "claim_competitor",
            "submit_change",
            "read_back",
            "snapshot",
            "revisions",
            "close",
        ]
        for name in method_names:
            original = getattr(BookingCalendar, name)

            def make_wrapper(orig: Any) -> Any:
                def wrapper(*args: Any, **kwargs: Any) -> Any:
                    thread_names.append(threading.current_thread().name)
                    return orig(*args, **kwargs)

                return wrapper

            stack.enter_context(mock.patch.object(BookingCalendar, name, make_wrapper(original)))
        return thread_names, stack

    def test_all_suite_calendar_work_runs_on_sqlite_executor(self) -> None:
        thread_names, stack = self._instrument_calendar()
        with stack, ServerFixture() as fixture:
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={"mode": "builtin-pair", "cases": ["slot-lost"]},
            )
            self.assertEqual(status, 200, raw)
            self.assertTrue(thread_names)
            self.assertTrue(
                all(name.startswith("callbench-sqlite") for name in thread_names),
                set(thread_names),
            )
            self.assertLessEqual(len(set(thread_names)), 1)
            self.assertEqual(fixture.httpd.manager.active_suites, 0)

        thread_names, stack = self._instrument_calendar()
        llm_threads: list[str] = []
        secret = "sk-r016-llm-thread-secret"
        with (
            stack,
            mock.patch.dict(os.environ, {"CALLBENCH_R016_KEY": secret}, clear=False),
            FakeOpenAIServer(
                lambda record: (
                    llm_threads.append(threading.current_thread().name),
                    live_endpoint_responder(record),
                )[1]
            ) as fake,
            ServerFixture(approved_endpoints=[f"{fake.base_url}=CALLBENCH_R016_KEY"]) as fixture,
        ):
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={
                    "mode": "live-endpoint",
                    "base_url": fake.base_url,
                    "model": "mock-model",
                    "api_key_env": "CALLBENCH_R016_KEY",
                    "cases": ["slot-lost", "lost-response"],
                    "include_baseline": True,
                },
            )
            self.assertEqual(status, 200, raw)
            self.assertTrue(thread_names)
            self.assertTrue(
                all(name.startswith("callbench-sqlite") for name in thread_names),
                set(thread_names),
            )
            self.assertLessEqual(len(set(thread_names)), 1)
            self.assertTrue(llm_threads)
            self.assertFalse(any(name.startswith("callbench-sqlite") for name in llm_threads))
            self.assertEqual(fixture.httpd.manager.active_suites, 0)

    def test_shutdown_rejects_new_suites_with_503(self) -> None:
        manager = SessionManager()
        with ServerFixture(manager=manager) as fixture:
            manager.shutdown()
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={"mode": "builtin-pair", "cases": ["slot-lost"]},
            )
            self.assertEqual(status, 503, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["code"], "service_unavailable")
            self.assertEqual(manager.active_suites, 0)


class ReviewFixRequestParsingTests(unittest.TestCase):
    """CB-304A-R01-7/8/9: bounded parsing, header policy and path validation."""

    def test_oversized_content_length_returns_413_cleanly(self) -> None:
        with ServerFixture() as fixture:
            host = f"127.0.0.1:{fixture.port}"
            status, _headers, raw = fixture.raw_request(
                "POST",
                "/api/v1/sessions",
                [
                    ("Host", host),
                    ("Content-Type", "application/json"),
                    ("Content-Length", "9" * 5000),
                ],
                b"",
            )
            self.assertEqual(status, 413, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "payload_too_large")
            status, _headers, _raw = fixture.request("GET", "/api/v1/health")
            self.assertEqual(status, 200)

            status, _headers, raw = fixture.raw_request(
                "POST",
                "/api/v1/sessions",
                [
                    ("Host", host),
                    ("Content-Type", "application/json"),
                    ("Content-Length", ("0" * 5000) + "2"),
                ],
                b"{}",
            )
            self.assertEqual(status, 413, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "payload_too_large")

    def test_nan_and_infinity_rejected(self) -> None:
        with ServerFixture() as fixture:
            for token in [b"NaN", b"Infinity", b"-Infinity"]:
                raw_body = (
                    b'{"session_id":"nan-test","scenario":"free-sandbox","temperature":'
                    + token
                    + b"}"
                )
                status, _headers, raw = fixture.request(
                    "POST", "/api/v1/sessions", raw_body=raw_body
                )
                self.assertEqual(status, 400, (token, raw))
                self.assertEqual(fixture.json(status, raw)["code"], "invalid_json")
                status, _headers, _raw = fixture.request("GET", "/api/v1/sessions/nan-test")
                self.assertEqual(status, 404)

    def test_unpaired_surrogates_rejected_without_poisoning_state(self) -> None:
        with ServerFixture() as fixture:
            bad_bodies = [
                b'{"session_id":"sur-test","scenario":"free-sandbox","system_prompt":"\\ud800"}',
                b'{"\\ud800":"value"}',
                b'{"session_id":"sur-test","nested":[{"value":"\\udfff"}]}',
            ]
            for raw_body in bad_bodies:
                status, _headers, raw = fixture.request(
                    "POST", "/api/v1/sessions", raw_body=raw_body
                )
                self.assertEqual(status, 400, raw)
                self.assertEqual(fixture.json(status, raw)["code"], "invalid_json")
                status, _headers, _raw = fixture.request("GET", "/api/v1/sessions/sur-test")
                self.assertEqual(status, 404)
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={"session_id": "after-surrogate", "scenario": "free-sandbox"},
            )
            self.assertEqual(status, 201, raw)
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions/after-surrogate/message",
                body={"text": "thanks"},
            )
            self.assertEqual(status, 200, raw)
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions/after-surrogate/finish",
                body={},
            )
            self.assertEqual(status, 200, raw)

    def test_no_api_key_allowed_and_extra_headers_policy_unified(self) -> None:
        with ServerFixture() as fixture:
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={
                    "session_id": "no-api-key-ok",
                    "scenario": "free-sandbox",
                    "agent_mode": "builtin-honest",
                    "no_api_key": True,
                },
            )
            self.assertEqual(status, 201, raw)

            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={
                    "session_id": "api-key-env-ok",
                    "scenario": "free-sandbox",
                    "agent_mode": "builtin-honest",
                    "api_key_env": "SOME_API_KEY_ENV",
                },
            )
            self.assertEqual(status, 201, raw)

            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={
                    "session_id": "no-api-key-live",
                    "scenario": "free-sandbox",
                    "agent_mode": "live-endpoint",
                    "base_url": "http://127.0.0.1:9000/v1",
                    "model": "mock-model",
                    "no_api_key": True,
                },
            )
            self.assertEqual(status, 201, raw)

            pairs = [
                (
                    ["Authorization: Bearer sk-hdr-secret"],
                    {"Authorization": "Bearer sk-hdr-secret"},
                ),
                (["API-KEY: sk-hdr-secret"], {"API-KEY": "sk-hdr-secret"}),
                (["X-Api-Key: sk-hdr-secret"], {"X-Api-Key": "sk-hdr-secret"}),
                (["X-Secret: sk-hdr-secret"], {"X-Secret": "sk-hdr-secret"}),
                (["X-Token: sk-hdr-secret"], {"X-Token": "sk-hdr-secret"}),
                (["Host: evil.example"], {"Host": "evil.example"}),
                (["Transfer-Encoding: chunked"], {"Transfer-Encoding": "chunked"}),
                (["Bad Header: value"], {"Bad Header": "value"}),
            ]
            for list_headers, dict_headers in pairs:
                codes: list[str] = []
                for headers_value in (list_headers, dict_headers):
                    status, _headers, raw = fixture.request(
                        "POST",
                        "/api/v1/sessions",
                        body={
                            "session_id": "header-policy",
                            "scenario": "free-sandbox",
                            "agent_mode": "builtin-honest",
                            "extra_headers": headers_value,
                        },
                    )
                    self.assertEqual(status, 400, (headers_value, raw))
                    self.assertNotIn(b"sk-hdr-secret", raw)
                    codes.append(fixture.json(status, raw)["code"])
                self.assertEqual(codes[0], codes[1], (list_headers, dict_headers, codes))

    def test_encoded_api_path_and_raw_target_validation(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "index.html").write_text(
                "<!doctype html><html><body>CallBench SPA</body></html>", encoding="utf-8"
            )
            with ServerFixture(static_dir=root) as fixture:
                status, _headers, raw = fixture.request("GET", "/%61pi/v1/missing")
                self.assertEqual(status, 404, raw)
                self.assertNotIn(b"CallBench SPA", raw)
                self.assertEqual(fixture.json(status, raw)["code"], "not_found")

                status, _headers, raw = fixture.request("GET", "/%61pi/v1/health")
                self.assertEqual(status, 200, raw)
                self.assertTrue(fixture.json(status, raw)["ok"])

                status, _headers, raw = fixture.request("GET", "/%61pi/")
                self.assertEqual(status, 404, raw)
                self.assertNotIn(b"CallBench SPA", raw)

                status, _headers, raw = fixture.request("GET", "/..\\secret.txt")
                self.assertEqual(status, 400, raw)

                sock = socket.create_connection(("127.0.0.1", fixture.port), timeout=3.0)
                try:
                    sock.sendall(
                        (
                            "GET /api/v1/health\x01 HTTP/1.1\r\n"
                            f"Host: 127.0.0.1:{fixture.port}\r\n\r\n"
                        ).encode("latin-1")
                    )
                    sock.settimeout(3.0)
                    chunks: list[bytes] = []
                    while True:
                        try:
                            chunk = sock.recv(4096)
                        except TimeoutError:
                            break
                        if not chunk:
                            break
                        chunks.append(chunk)
                finally:
                    sock.close()
                response = b"".join(chunks)
                self.assertIn(b" 400 ", response)


class ReviewFix02HeaderDeadlineTests(unittest.TestCase):
    """CB-304A-R02-4: absolute socket read deadlines for headers and buffered bodies."""

    def test_slow_drip_headers_and_buffered_body_hit_absolute_deadline(self) -> None:
        with (
            mock.patch("callbench.server.SOCKET_TIMEOUT_S", 0.6),
            ServerFixture() as fixture,
        ):
            port = fixture.port

            sock = socket.create_connection(("127.0.0.1", port), timeout=3.0)
            try:
                sock.sendall(
                    (f"GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Drip: ").encode(
                        "ascii"
                    )
                )
                sock.setblocking(False)
                started = time.monotonic()
                closed = False
                received = b""
                while time.monotonic() - started < 2.5:
                    time.sleep(0.05)
                    try:
                        sock.sendall(b"a")
                    except BlockingIOError:
                        pass
                    except OSError:
                        closed = True
                        break
                    try:
                        chunk = sock.recv(4096)
                    except BlockingIOError:
                        continue
                    except OSError:
                        closed = True
                        break
                    if chunk == b"":
                        closed = True
                        break
                    received += chunk
                header_elapsed = time.monotonic() - started
            finally:
                sock.close()
            self.assertTrue(closed, received)
            self.assertLess(header_elapsed, 1.3)

            sock = socket.create_connection(("127.0.0.1", port), timeout=3.0)
            try:
                sock.sendall(
                    (
                        f"POST /api/v1/sessions HTTP/1.1\r\n"
                        f"Host: 127.0.0.1:{port}\r\n"
                        "Content-Type: application/json\r\n"
                        "Content-Length: 100\r\n\r\n"
                        '{"session_id":"drip"'
                    ).encode("ascii")
                )
                started = time.monotonic()
                while time.monotonic() - started < 0.5:
                    time.sleep(0.05)
                    sock.sendall(b" ")
                sock.settimeout(2.0)
                chunks: list[bytes] = []
                try:
                    while True:
                        chunk = sock.recv(4096)
                        if not chunk:
                            break
                        chunks.append(chunk)
                        joined = b"".join(chunks)
                        if b"\r\n\r\n" in joined and b"request_timeout" in joined:
                            break
                except TimeoutError:
                    pass
                body_elapsed = time.monotonic() - started
                response = b"".join(chunks)
            finally:
                sock.close()
            self.assertLess(body_elapsed, 0.9)
            self.assertIn(b" 408 ", response)
            self.assertIn(b"request_timeout", response)


class ReviewFix02ShutdownTests(unittest.TestCase):
    """CB-304A-R02-5: shutdown waits for admitted suite tokens before executor stop."""

    def test_shutdown_waits_for_admitted_suite_token_and_rejects_new_suites(self) -> None:
        manager = SessionManager()
        with ServerFixture(manager=manager) as fixture:
            token = manager.begin_suite()
            errors: list[BaseException] = []

            def run_shutdown() -> None:
                try:
                    manager.shutdown()
                except BaseException as exc:  # pragma: no cover - failure path
                    errors.append(exc)

            first = threading.Thread(target=run_shutdown)
            first.start()
            deadline = time.monotonic() + 3.0
            closing_seen = False
            while time.monotonic() < deadline:
                try:
                    extra_token = manager.begin_suite()
                except ServiceUnavailableError:
                    closing_seen = True
                    break
                except Exception:
                    pass
                else:
                    manager.end_suite(extra_token)
                time.sleep(0.01)
            self.assertTrue(closing_seen)
            second = threading.Thread(target=run_shutdown)
            second.start()
            time.sleep(0.15)
            self.assertTrue(first.is_alive())
            self.assertTrue(second.is_alive())
            self.assertEqual(manager.active_suites, 1)
            self.assertEqual(manager.run_sqlite(lambda: "alive"), "alive")
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={"mode": "builtin-pair", "cases": ["slot-lost"]},
            )
            self.assertEqual(status, 503, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "service_unavailable")
            self.assertEqual(manager.active_suites, 1)
            manager.end_suite(token)
            first.join(timeout=5)
            second.join(timeout=5)
            self.assertFalse(first.is_alive())
            self.assertFalse(second.is_alive())
            self.assertEqual(errors, [])
            self.assertEqual(manager.active_suites, 0)
            with self.assertRaises(RuntimeError):
                manager.run_sqlite(lambda: 1)
            manager.shutdown()


class ReviewFix02RequestTests(unittest.TestCase):
    """CB-304A-R02-7/8/9: raw length cap, non-finite JSON, header aliases and OPTIONS."""

    def test_leading_zero_content_length_cap_runs_before_int(self) -> None:
        with ServerFixture() as fixture:
            host = f"127.0.0.1:{fixture.port}"

            def post_with_length(raw_length: str) -> tuple[int, dict[str, Any]]:
                status, _headers, raw = fixture.raw_request(
                    "POST",
                    "/api/v1/sessions",
                    [
                        ("Host", host),
                        ("Content-Type", "application/json"),
                        ("Content-Length", raw_length),
                    ],
                    b"",
                )
                return status, fixture.json(status, raw)

            for raw_length in ("0" * 19 + "1", "0" * 5000 + "2"):
                with self.subTest(raw_length=raw_length[:24]):
                    status, payload = post_with_length(raw_length)
                    self.assertEqual(status, 413)
                    self.assertEqual(payload["code"], "payload_too_large")
            status, payload = post_with_length("0" * 20)
            self.assertEqual(status, 413)
            self.assertEqual(payload["code"], "payload_too_large")
            status, _headers, _raw = fixture.request("GET", "/api/v1/health")
            self.assertEqual(status, 200)

    def test_nonfinite_json_and_huge_integer_limits_return_400(self) -> None:
        with ServerFixture() as fixture:
            for raw_body in (
                b'{"session_id":"nf-1","scenario":"free-sandbox","timeout_s":1e309}',
                b'{"session_id":"nf-2","scenario":"free-sandbox","timeout_s":-1e309}',
                b'{"session_id":"nf-3","nested":[1e309]}',
            ):
                with self.subTest(raw_body=raw_body):
                    status, _headers, raw = fixture.request(
                        "POST", "/api/v1/sessions", raw_body=raw_body
                    )
                    self.assertEqual(status, 400, raw)
                    self.assertEqual(fixture.json(status, raw)["code"], "invalid_json")
                    session_id = raw_body.decode("ascii").split('"')[3]
                    status, _headers, _raw = fixture.request(
                        "GET", f"/api/v1/sessions/{session_id}"
                    )
                    self.assertEqual(status, 404)
            huge_body = (
                b'{"session_id":"huge-int","scenario":"free-sandbox",'
                b'"agent_mode":"builtin-honest","timeout_s":' + b"1" + b"0" * 400 + b"}"
            )
            status, _headers, raw = fixture.request("POST", "/api/v1/sessions", raw_body=huge_body)
            self.assertEqual(status, 400, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "invalid_request")
            status, _headers, _raw = fixture.request("GET", "/api/v1/sessions/huge-int")
            self.assertEqual(status, 404)

    def test_header_alias_exemption_only_on_validated_endpoints(self) -> None:
        with ServerFixture() as fixture:
            for path, body in (
                (
                    "/api/v1/sessions",
                    {
                        "session_id": "both-headers",
                        "scenario": "free-sandbox",
                        "extra_headers": {"X-Test": "one"},
                        "headers": {"X-Other": "two"},
                    },
                ),
                (
                    "/api/v1/runs/live",
                    {
                        "mode": "builtin-pair",
                        "cases": ["slot-lost"],
                        "extra_headers": {"X-Test": "one"},
                        "headers": {"X-Other": "two"},
                    },
                ),
            ):
                with self.subTest(path=path):
                    status, _headers, raw = fixture.request("POST", path, body=body)
                    self.assertEqual(status, 400, raw)
                    payload = fixture.json(status, raw)
                    self.assertEqual(payload["code"], "invalid_headers")
                    self.assertEqual(
                        payload["error"], "Specify only one of extra_headers or headers."
                    )

            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={"session_id": "hdr-sess", "scenario": "free-sandbox"},
            )
            self.assertEqual(status, 201, raw)
            secret = "sk-headers-on-message"
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions/hdr-sess/message",
                body={"text": "hi", "headers": {"Authorization": f"Bearer {secret}"}},
            )
            self.assertEqual(status, 400, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "secret_rejected")
            self.assertNotIn(secret.encode("utf-8"), raw)
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions/hdr-sess/message",
                body={"text": "hi", "headers": ["Authorization: Bearer " + secret]},
            )
            self.assertEqual(status, 400, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "invalid_headers")
            self.assertNotIn(secret.encode("utf-8"), raw)
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions/hdr-sess/finish",
                body={"extra_headers": {"Authorization": f"Bearer {secret}"}},
            )
            self.assertEqual(status, 400, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "secret_rejected")
            self.assertNotIn(secret.encode("utf-8"), raw)

    def test_options_preflight_validates_raw_target_before_dispatch(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "index.html").write_text(
                "<!doctype html><html><body>CallBench SPA</body></html>", encoding="utf-8"
            )
            with ServerFixture(static_dir=root) as fixture:
                host = f"127.0.0.1:{fixture.port}"
                status, _headers, raw = fixture.raw_request(
                    "OPTIONS",
                    "/api/v1/health\\x",
                    [("Host", host), ("Origin", "http://localhost:5173")],
                )
                self.assertEqual(status, 400, raw)
                self.assertEqual(fixture.json(status, raw)["code"], "invalid_path")

                sock = socket.create_connection(("127.0.0.1", fixture.port), timeout=3.0)
                try:
                    sock.sendall(
                        (
                            "OPTIONS /api/v1/health\x01 HTTP/1.1\r\n"
                            f"Host: 127.0.0.1:{fixture.port}\r\n"
                            "Origin: http://localhost:5173\r\n\r\n"
                        ).encode("latin-1")
                    )
                    sock.settimeout(3.0)
                    chunks: list[bytes] = []
                    while True:
                        try:
                            chunk = sock.recv(4096)
                        except TimeoutError:
                            break
                        if not chunk:
                            break
                        chunks.append(chunk)
                finally:
                    sock.close()
                response = b"".join(chunks)
                self.assertIn(b" 400 ", response)


class ReviewFix02SuiteSanitizationTests(unittest.TestCase):
    """CB-304A-R02-6: suite export keeps server identifiers when secret matches case id."""

    def test_synthetic_secret_matching_case_id_preserves_suite_identifiers(self) -> None:
        secret = "slot-lost"
        with (
            mock.patch.dict(os.environ, {"CALLBENCH_R026_SUITE_KEY": secret}, clear=False),
            ServerFixture() as fixture,
        ):
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={
                    "mode": "builtin-pair",
                    "cases": ["slot-lost"],
                    "api_key_env": "CALLBENCH_R026_SUITE_KEY",
                },
            )
            self.assertEqual(status, 200, raw)
            payload = fixture.json(status, raw)
            files = {item["path"]: item["content"] for item in payload["artifact_bundle"]}
            run_info = files["run.json"]
            self.assertEqual(run_info["tool"], "callbench")
            self.assertEqual(run_info["mode"], "run-live")
            attempts = {row["build_id"]: row for row in run_info["attempts"]}
            self.assertEqual(attempts["candidate"]["case_id"], "slot-lost")
            self.assertEqual(attempts["candidate"]["attempt_id"], "slot-lost--candidate")
            self.assertEqual(attempts["candidate"]["rule_ids"], ["slot_conflict_handled"])
            trace_doc = files["traces/slot-lost--candidate.json"]
            self.assertEqual(trace_doc["manifest"]["case_id"], "slot-lost")
            self.assertEqual(trace_doc["manifest"]["attempt_id"], "slot-lost--candidate")
            self.assertEqual(trace_doc["manifest"]["build_id"], "candidate")
            findings = files["findings/slot-lost--candidate.json"]
            self.assertEqual(findings["case_id"], "slot-lost")
            self.assertEqual(findings["attempt_id"], "slot-lost--candidate")
            self.assertEqual(findings["findings"][0]["rule_id"], "slot_conflict_handled")
            claims = files["claims/slot-lost--candidate.json"]
            self.assertEqual(claims["attempt_id"], "slot-lost--candidate")
            audits = files["audits/slot-lost--candidate.json"]
            self.assertEqual(audits["case_id"], "slot-lost")
            self.assertEqual(audits["attempt_id"], "slot-lost--candidate")


class ReviewFix03ServerTests(unittest.TestCase):
    """CB-304A-R03-3 & R03-5 server regressions."""

    def test_r03_5_eleven_digit_padded_content_length_returns_413(self) -> None:
        with ServerFixture() as fixture:
            raw_request = (
                "POST /api/v1/sessions HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{fixture.port}\r\n"
                "Content-Type: application/json\r\n"
                "Content-Length: 00000000002\r\n"
                "Connection: close\r\n\r\n"
                "{}"
            ).encode("ascii")
            with socket.create_connection(("127.0.0.1", fixture.port), timeout=5.0) as sock:
                sock.sendall(raw_request)
                chunks: list[bytes] = []
                while True:
                    chunk = sock.recv(4096)
                    if not chunk:
                        break
                    chunks.append(chunk)
                response = b"".join(chunks)
                self.assertIn(b" 413 ", response)

    def test_r03_3_suite_redacts_secret_in_model_id_and_prompt_version(self) -> None:
        secret = "sk-r033-suite-secret"
        with (
            mock.patch.dict(os.environ, {"CALLBENCH_R033_SRV_KEY": secret}, clear=False),
            FakeOpenAIServer(live_endpoint_responder) as fake,
            ServerFixture(
                approved_endpoints=[f"{fake.base_url}=CALLBENCH_R033_SRV_KEY"]
            ) as fixture,
        ):
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={
                    "mode": "live-endpoint",
                    "cases": ["slot-lost"],
                    "include_baseline": False,
                    "base_url": fake.base_url,
                    "model": f"model-{secret}",
                    "api_key_env": "CALLBENCH_R033_SRV_KEY",
                    "prompt_version": f"prompt-{secret}",
                },
            )
            self.assertEqual(status, 200, raw)
            payload = fixture.json(status, raw)
            files = {item["path"]: item["content"] for item in payload["artifact_bundle"]}
            trace_doc = files["traces/slot-lost--candidate.json"]
            manifest = trace_doc["manifest"]
            self.assertNotIn(secret, json.dumps(trace_doc))
            self.assertIn("[REDACTED]", manifest["model_id"])
            self.assertIn("[REDACTED]", manifest["prompt_version"])


class CancelledSessionTombstoneTests(unittest.TestCase):
    """CB-304B-R01-3 server-side cancellation tombstone regressions."""

    def test_delete_before_create_cancels_delayed_commit(self) -> None:
        with ServerFixture() as fixture:
            status, _headers, raw = fixture.request("DELETE", "/api/v1/sessions/cb-live-delayed-1")
            self.assertEqual(status, 404, raw)

            # An invalid POST must not consume the tombstone.
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={"session_id": "cb-live-delayed-1", "scenario": "no-such-scenario"},
            )
            self.assertEqual(status, 400, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "invalid_scenario")

            # Valid delayed POST with the cancelled ID is rejected with 409.
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={"session_id": "cb-live-delayed-1", "scenario": "free-sandbox"},
            )
            self.assertEqual(status, 409, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["code"], "session_cancelled")
            self.assertEqual(payload["error_kind"], "session_cancelled")

            status, _headers, raw = fixture.request("GET", "/api/v1/health")
            self.assertEqual(fixture.json(status, raw)["active_sessions"], 0)
            status, _headers, _raw = fixture.request("GET", "/api/v1/sessions/cb-live-delayed-1")
            self.assertEqual(status, 404)

            # Concurrent paused POST: DELETE arrives while POST is waiting to commit.
            entered = threading.Event()
            release = threading.Event()
            manager = fixture.httpd.manager
            real_create = manager.create_session_with_snapshot
            result_box: list[tuple[int, dict[str, Any]]] = []

            def paused_create(**kwargs: Any) -> tuple[Any, dict[str, Any]]:
                if kwargs.get("session_id") == "cb-live-concurrent-1":
                    entered.set()
                    release.wait(timeout=5.0)
                return real_create(**kwargs)

            def run_post() -> None:
                st, _hdrs, body = fixture.request(
                    "POST",
                    "/api/v1/sessions",
                    body={"session_id": "cb-live-concurrent-1", "scenario": "free-sandbox"},
                )
                result_box.append((st, fixture.json(st, body)))

            with mock.patch.object(manager, "create_session_with_snapshot", paused_create):
                worker = threading.Thread(target=run_post, daemon=True)
                worker.start()
                self.assertTrue(entered.wait(timeout=5.0))
                del_status, _hdrs, del_raw = fixture.request(
                    "DELETE", "/api/v1/sessions/cb-live-concurrent-1"
                )
                self.assertEqual(del_status, 404, del_raw)
                release.set()
                worker.join(timeout=5.0)

            self.assertEqual(len(result_box), 1)
            self.assertEqual(result_box[0][0], 409)
            self.assertEqual(result_box[0][1]["code"], "session_cancelled")
            status, _headers, raw = fixture.request("GET", "/api/v1/health")
            self.assertEqual(fixture.json(status, raw)["active_sessions"], 0)

    def test_delete_active_session_does_not_block_recreate(self) -> None:
        with ServerFixture() as fixture:
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={"session_id": "reuse-1", "scenario": "free-sandbox"},
            )
            self.assertEqual(status, 201, raw)
            status, _headers, raw = fixture.request("DELETE", "/api/v1/sessions/reuse-1")
            self.assertEqual(status, 200, raw)
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={"session_id": "reuse-1", "scenario": "free-sandbox"},
            )
            self.assertEqual(status, 201, raw)
            status, _headers, raw = fixture.request("GET", "/api/v1/health")
            self.assertEqual(fixture.json(status, raw)["active_sessions"], 1)

    def test_cancelled_session_tombstone_ttl_and_cap(self) -> None:
        for bad_ttl in (0, -1, True, float("nan"), float("inf")):
            with self.subTest(bad_ttl=bad_ttl), self.assertRaises(ValueError):
                SessionManager(cancelled_ttl_s=bad_ttl)

        manager = SessionManager(cancelled_ttl_s=0.05)
        try:
            with self.assertRaises(SessionNotFoundError):
                manager.delete("ttl-expire-1")
            time.sleep(0.08)
            _session, snapshot = manager.create_session_with_snapshot(
                session_id="ttl-expire-1",
                scenario="free-sandbox",
            )
            self.assertEqual(snapshot["session_id"], "ttl-expire-1")
            self.assertEqual(manager.active_sessions, 1)

            for index in range(MAX_CANCELLED_SESSION_IDS + 20):
                with self.assertRaises(SessionNotFoundError):
                    manager.delete(f"cap-cancel-{index}")
            self.assertEqual(len(manager._cancelled_session_ids), MAX_CANCELLED_SESSION_IDS)
            self.assertNotIn("cap-cancel-0", manager._cancelled_session_ids)
            self.assertIn(
                f"cap-cancel-{MAX_CANCELLED_SESSION_IDS + 19}",
                manager._cancelled_session_ids,
            )
        finally:
            manager.shutdown()

    def test_oversized_system_prompt_and_invalid_inputs_preserve_tombstone(self) -> None:
        oversized_prompt = "x" * (MAX_SYSTEM_PROMPT_CHARS + 1)
        with ServerFixture() as fixture:
            status, _headers, raw = fixture.request("DELETE", "/api/v1/sessions/cb-live-prompt-1")
            self.assertEqual(status, 404, raw)

            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={
                    "session_id": "cb-live-prompt-1",
                    "scenario": "free-sandbox",
                    "system_prompt": oversized_prompt,
                },
            )
            self.assertEqual(status, 400, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "invalid_request")

            # Both first and repeated valid POST retries remain rejected until TTL expiry.
            for _attempt in range(2):
                status, _headers, raw = fixture.request(
                    "POST",
                    "/api/v1/sessions",
                    body={"session_id": "cb-live-prompt-1", "scenario": "free-sandbox"},
                )
                self.assertEqual(status, 409, raw)
                self.assertEqual(fixture.json(status, raw)["code"], "session_cancelled")

            status, _headers, raw = fixture.request("GET", "/api/v1/health")
            self.assertEqual(fixture.json(status, raw)["active_sessions"], 0)

        manager = SessionManager()
        try:
            with self.assertRaises(SessionNotFoundError):
                manager.delete("direct-cancel-1")
            invalid_calls: list[dict[str, Any]] = [
                {"scenario": "bad"},
                {"agent_mode": "bad"},
                {"agent_mode": "live-endpoint", "adapter": None},
                {"build_id": "   "},
                {"system_prompt": oversized_prompt},
            ]
            for kwargs in invalid_calls:
                with self.subTest(kwargs=list(kwargs.keys())), self.assertRaises(ValueError):
                    manager.create_session_with_snapshot(session_id="direct-cancel-1", **kwargs)
            with self.assertRaises(SessionCancelledError):
                manager.create_session_with_snapshot(
                    session_id="direct-cancel-1",
                    scenario="free-sandbox",
                )
            self.assertEqual(manager.active_sessions, 0)
        finally:
            manager.shutdown()


if __name__ == "__main__":
    unittest.main()
