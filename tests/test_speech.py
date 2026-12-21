"""CB-306B server-side optional Groq speech endpoint tests (mock-only)."""

from __future__ import annotations

import contextlib
import http.client
import http.server
import io
import json
import os
import socket
import struct
import subprocess
import sys
import threading
import time
import unittest
import urllib.request
import wave
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from callbench import speech  # noqa: E402
from callbench.providers import (  # noqa: E402
    PROVIDER_PRESETS,
    effective_api_key_env,
    resolve_adapter_config,
)
from callbench.runtime_adapter import (  # noqa: E402
    AdapterConfig,
    AdapterError,
    OpenAICompatAdapter,
)
from callbench.server import (  # noqa: E402
    MAX_BODY_BYTES,
    create_server,
    normalize_approved_endpoints,
)
from callbench.speech import (  # noqa: E402
    SpeechError,
    VoiceLimiter,
    VoiceLimitError,
)


def run_cli(
    *args: str, env_override: dict[str, str | None] | None = None
) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["PYTHONPATH"] = str(SRC) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    env["PYTHONUTF8"] = "1"
    if env_override:
        for name, value in env_override.items():
            if value is None:
                env.pop(name, None)
            else:
                env[name] = value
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


@contextlib.contextmanager
def env_with(**values: str) -> Iterator[None]:
    with mock.patch.dict(os.environ, values, clear=False):
        yield


@contextlib.contextmanager
def without_env(*names: str) -> Iterator[None]:
    with mock.patch.dict(os.environ, {}, clear=False):
        for name in names:
            os.environ.pop(name, None)
        yield


def make_wav(frames: int = 800) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(24000)
        writer.writeframes(b"\x00\x00" * frames)
    return buffer.getvalue()


def make_wav_data_before_fmt(frames: int = 800) -> bytes:
    valid = make_wav(frames=frames)
    fmt_size = struct.unpack_from("<I", valid, 16)[0]
    fmt_end = 20 + fmt_size + (fmt_size & 1)
    fmt_chunk = valid[12:fmt_end]
    data_chunk = valid[fmt_end:]
    body = b"WAVE" + data_chunk + fmt_chunk
    return b"RIFF" + struct.pack("<I", len(body)) + body


def wav_responder(_record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
    return 200, {"Content-Type": "audio/wav"}, make_wav()


def make_popen_capture(
    real_popen: Any,
    spawned: list[tuple[list[str], dict[str, Any], subprocess.Popen[bytes]]],
) -> Any:
    def capture(args: list[str], **kwargs: Any) -> subprocess.Popen[bytes]:
        process = real_popen(args, **kwargs)
        spawned.append((list(args), dict(kwargs), process))
        return process

    return capture


class _FakeSpeechHandler(http.server.BaseHTTPRequestHandler):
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
        result = responder(record)
        if result is None:
            self.close_connection = True
            return
        status, headers, response_body = result
        try:
            self.send_response(status)
            for key, value in headers.items():
                self.send_header(key, value)
            if not any(key.lower() == "content-length" for key in headers):
                self.send_header("Content-Length", str(len(response_body)))
            self.end_headers()
            if response_body:
                self.wfile.write(response_body)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def do_GET(self) -> None:
        record = {
            "path": self.path,
            "headers": {key.lower(): value for key, value in self.headers.items()},
            "body": None,
            "raw_body": b"",
        }
        server = self.server
        server.records.append(record)
        status, headers, response_body = server.responder(record)
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        if not any(key.lower() == "content-length" for key in headers):
            self.send_header("Content-Length", str(len(response_body)))
        self.end_headers()
        with contextlib.suppress(BrokenPipeError, ConnectionResetError, OSError):
            if response_body:
                self.wfile.write(response_body)

    def log_message(self, format: str, *args: Any) -> None:
        return


class FakeSpeechServer:
    def __init__(self, responder: Any) -> None:
        self.records: list[dict[str, Any]] = []
        self._httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _FakeSpeechHandler)
        self._httpd.daemon_threads = True
        self._httpd.block_on_close = False
        self._httpd.records = self.records
        self._httpd.responder = responder
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)

    @property
    def origin(self) -> str:
        port = int(self._httpd.server_address[1])
        return f"http://127.0.0.1:{port}"

    @property
    def url(self) -> str:
        return f"{self.origin}/openai/v1/audio/speech"

    def __enter__(self) -> FakeSpeechServer:
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=2)


class RawStallingSpeechServer:
    """Loopback transport that stalls before headers or trickles response bytes."""

    def __init__(self, mode: str) -> None:
        self.mode = mode
        self._stop = threading.Event()
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen(4)
        self._sock.settimeout(0.1)
        self._thread = threading.Thread(target=self._serve, daemon=True)

    @property
    def url(self) -> str:
        port = int(self._sock.getsockname()[1])
        return f"http://127.0.0.1:{port}/openai/v1/audio/speech"

    @staticmethod
    def _read_request(conn: socket.socket) -> None:
        conn.settimeout(0.2)
        buffer = b""
        while b"\r\n\r\n" not in buffer and not buffer.endswith(b"\n\n"):
            try:
                chunk = conn.recv(4096)
            except (TimeoutError, OSError):
                return
            if not chunk:
                return
            buffer += chunk
        head, _, body = buffer.partition(b"\r\n\r\n")
        content_length = 0
        for line in head.split(b"\r\n")[1:]:
            name, _, value = line.partition(b":")
            if name.strip().lower() == b"content-length":
                with contextlib.suppress(ValueError):
                    content_length = int(value.strip())
        while len(body) < content_length:
            try:
                chunk = conn.recv(min(4096, content_length - len(body)))
            except (TimeoutError, OSError):
                return
            if not chunk:
                return
            body += chunk

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _address = self._sock.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            with conn:
                self._read_request(conn)
                with contextlib.suppress(OSError):
                    if self.mode == "stall_headers":
                        self._stop.wait(10.0)
                    elif self.mode == "trickle_headers":
                        conn.sendall(b"HTTP/1.1 200 OK\r\n")
                        while not self._stop.wait(0.05):
                            conn.sendall(b"X-Slow: 1\r\n")
                    elif self.mode == "trickle_body":
                        conn.sendall(
                            b"HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\n"
                            b"Content-Length: 100000\r\n\r\n"
                        )
                        while not self._stop.wait(0.05):
                            conn.sendall(b"\x00")

    def __enter__(self) -> RawStallingSpeechServer:
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._stop.set()
        with contextlib.suppress(OSError):
            self._sock.close()
        self._thread.join(timeout=2.0)


class VoiceServerFixture:
    def __init__(self, *, voice_provider: str | None = "groq") -> None:
        self.httpd = create_server("127.0.0.1", 0, voice_provider=voice_provider)
        self.port = int(self.httpd.server_address[1])
        self._thread = threading.Thread(
            target=self.httpd.serve_forever,
            kwargs={"poll_interval": 0.02},
            daemon=True,
        )

    def __enter__(self) -> VoiceServerFixture:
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


class SpeechModuleTests(unittest.TestCase):
    def setUp(self) -> None:
        speech.reset_process_voice_limiter()

    def tearDown(self) -> None:
        speech.reset_process_voice_limiter()

    def test_fixed_endpoint_model_and_payload(self) -> None:
        self.assertEqual(speech.GROQ_SPEECH_URL, "https://api.groq.com/openai/v1/audio/speech")
        self.assertEqual(speech.GROQ_SPEECH_MODEL, "canopylabs/orpheus-v1-english")
        self.assertEqual(speech.VOICE_API_KEY_ENV, "CALLBENCH_GROQ_VOICE_KEY")
        wav = make_wav()
        with (
            FakeSpeechServer(wav_responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
        ):
            audio = speech.synthesize_groq_speech(
                "Hello caller.", "hannah", api_key="test-key", timeout_s=2.5
            )
        self.assertEqual(audio, wav)
        self.assertEqual(len(fake.records), 1)
        record = fake.records[0]
        self.assertEqual(record["path"], "/openai/v1/audio/speech")
        self.assertEqual(record["headers"]["authorization"], "Bearer test-key")
        self.assertEqual(record["headers"]["content-type"], "application/json")
        self.assertEqual(record["headers"]["accept"], "audio/wav")
        self.assertTrue(record["headers"]["user-agent"].startswith("CallBench/"))
        self.assertEqual(
            record["body"],
            {
                "model": "canopylabs/orpheus-v1-english",
                "input": "Hello caller.",
                "voice": "hannah",
                "response_format": "wav",
            },
        )

    def test_streamed_wav_with_metadata_and_unknown_lengths(self) -> None:
        wav = make_wav()
        metadata = b"LIST" + struct.pack("<I", 4) + b"INFO"
        unknown = b"\xff" * 4
        stream = b"RIFF" + unknown + wav[8:36] + metadata + b"data" + unknown + wav[44:]
        with (
            FakeSpeechServer(lambda _: (200, {"Content-Type": "audio/wav"}, stream)) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
        ):
            audio = speech.synthesize_groq_speech("Hello", "hannah", api_key="test-key")
        with wave.open(io.BytesIO(audio)) as decoded:
            self.assertEqual(decoded.readframes(800), wav[44:])
        headers = {"Content-Type": "audio/wav", "Content-Length": str(len(stream))}
        with (
            FakeSpeechServer(lambda _: (200, headers, stream[:-2])) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            self.assertRaises(SpeechError) as ctx,
        ):
            speech.synthesize_groq_speech("Hello", "hannah", api_key="test-key")
        self.assertEqual(ctx.exception.error_kind, "invalid_audio")
        for bad in (stream[:-1], stream[:56], stream[:52] + wav[40:]):
            with self.assertRaises(SpeechError):
                speech.validate_wav(speech._finalize_streamed_wav(bad))

    def test_validate_wav_accepts_valid_and_rejects_malformed_audio(self) -> None:
        valid = make_wav()
        speech.validate_wav(valid)
        zero_frames = make_wav(frames=0)
        wrong_format = bytearray(valid)
        wrong_format[20:22] = b"\x03\x00"
        fmt_size_corrupt = bytearray(valid)
        fmt_size_corrupt[16:20] = b"\x02\x00\x00\x00"
        bad_inputs: list[tuple[str, bytes]] = [
            ("empty", b""),
            ("html", b"<html>not audio</html>"),
            ("truncated", valid[:-5]),
            ("trailing_junk", valid + b"junk"),
            ("wrong_riff", b"RIFX" + valid[4:]),
            ("wrong_wave", valid[:8] + b"AVI " + valid[12:]),
            ("zero_frames", zero_frames),
            ("non_pcm", bytes(wrong_format)),
            ("bad_fmt_chunk", bytes(fmt_size_corrupt)),
            ("header_only", valid[:44]),
            ("data_before_fmt", make_wav_data_before_fmt()),
        ]
        for label, data in bad_inputs:
            with self.subTest(label=label), self.assertRaises(SpeechError) as ctx:
                speech.validate_wav(data)
            self.assertEqual(ctx.exception.error_kind, "invalid_audio")

    def test_voice_limiter_busy_rolling_window_and_total_cap(self) -> None:
        now = [0.0]
        limiter = VoiceLimiter(clock=lambda: now[0])
        limiter.acquire()
        self.assertTrue(limiter.in_flight)
        with self.assertRaises(VoiceLimitError) as busy_ctx:
            limiter.acquire()
        self.assertEqual(busy_ctx.exception.kind, "busy")
        self.assertEqual(limiter.total_attempts, 1)
        limiter.release()
        self.assertFalse(limiter.in_flight)
        for _ in range(5):
            limiter.acquire()
            limiter.release()
        with self.assertRaises(VoiceLimitError) as rate_ctx:
            limiter.acquire()
        self.assertEqual(rate_ctx.exception.kind, "rate_limited")
        self.assertEqual(limiter.total_attempts, 6)
        now[0] = 60.0
        limiter.acquire()
        limiter.release()

        timestamps = iter(range(100))
        capped = VoiceLimiter(
            max_per_window=1,
            window_s=1.0,
            max_total=3,
            clock=lambda: next(timestamps) * 10.0,
        )
        for _ in range(3):
            capped.acquire()
            capped.release()
        with self.assertRaises(VoiceLimitError) as quota_ctx:
            capped.acquire()
        self.assertEqual(quota_ctx.exception.kind, "quota_exhausted")
        capped.reset()
        self.assertEqual(capped.total_attempts, 0)
        capped.acquire()
        capped.release()

    def test_resolve_voice_provider_consumes_private_key_only_when_enabled(self) -> None:
        with without_env("CALLBENCH_GROQ_VOICE_KEY"):
            self.assertEqual(speech.resolve_voice_provider(None), (None, None))
            with self.assertRaises(ValueError) as ctx:
                speech.resolve_voice_provider("groq")
            self.assertIn("CALLBENCH_GROQ_VOICE_KEY", str(ctx.exception))
            with self.assertRaises(ValueError):
                speech.resolve_voice_provider("other")
        with (
            env_with(GROQ_API_KEY="chat-only-key"),
            without_env("CALLBENCH_GROQ_VOICE_KEY"),
        ):
            with self.assertRaises(ValueError) as chat_ctx:
                speech.resolve_voice_provider("groq")
            self.assertIn("CALLBENCH_GROQ_VOICE_KEY", str(chat_ctx.exception))
            self.assertNotIn("chat-only-key", str(chat_ctx.exception))
        with env_with(CALLBENCH_GROQ_VOICE_KEY="test-server-key"):
            self.assertEqual(speech.resolve_voice_provider("groq"), ("groq", "test-server-key"))
            self.assertNotIn("CALLBENCH_GROQ_VOICE_KEY", os.environ)
        with env_with(CALLBENCH_GROQ_VOICE_KEY="  bad-key  "):
            with self.assertRaises(ValueError) as ctx_bad:
                speech.resolve_voice_provider("groq")
            self.assertNotIn("bad-key", str(ctx_bad.exception))
            self.assertNotIn("CALLBENCH_GROQ_VOICE_KEY", os.environ)
        with env_with(CALLBENCH_GROQ_VOICE_KEY="disabled-key"):
            self.assertEqual(speech.resolve_voice_provider(None), (None, None))
            self.assertNotIn("CALLBENCH_GROQ_VOICE_KEY", os.environ)

    def test_worker_deadline_includes_blocked_dns_connect_and_hung_worker(self) -> None:
        secret = "gsk-speech-blocked-worker-secret"
        blocked_scripts = {
            "blocked_dns": (
                "import socket, time\n"
                "def blocked(*args, **kwargs):\n"
                "    time.sleep(30)\n"
                "socket.getaddrinfo = blocked\n"
                "from callbench.speech_worker import main\n"
                "raise SystemExit(main())\n"
            ),
            "blocked_connect": (
                "import socket, time\n"
                "def blocked(*args, **kwargs):\n"
                "    time.sleep(30)\n"
                "socket.create_connection = blocked\n"
                "from callbench.speech_worker import main\n"
                "raise SystemExit(main())\n"
            ),
            "hung_worker": "import time; time.sleep(30)",
        }
        for mode, script in blocked_scripts.items():
            with self.subTest(mode=mode):
                real_popen = subprocess.Popen
                spawned: list[tuple[list[str], dict[str, Any], subprocess.Popen[bytes]]] = []

                with (
                    env_with(GROQ_API_KEY="chat-secret-must-not-reach-worker"),
                    mock.patch.object(
                        speech,
                        "_worker_command",
                        return_value=[sys.executable, "-P", "-c", script],
                    ),
                    mock.patch.object(
                        speech.subprocess,
                        "Popen",
                        side_effect=make_popen_capture(real_popen, spawned),
                    ),
                ):
                    started = time.monotonic()
                    with self.assertRaises(SpeechError) as ctx:
                        speech.synthesize_groq_speech(
                            "hello", "hannah", api_key=secret, timeout_s=0.3
                        )
                    elapsed = time.monotonic() - started
                self.assertEqual(ctx.exception.error_kind, "timeout")
                self.assertLess(elapsed, 2.0)
                self.assertNotIn(secret, str(ctx.exception))
                self.assertEqual(len(spawned), 1)
                argv, kwargs, process = spawned[0]
                self.assertNotIn(secret, " ".join(argv))
                self.assertIsNotNone(process.poll())
                worker_env = kwargs["env"]
                self.assertNotIn(secret, str(worker_env))
                self.assertNotIn("GROQ_API_KEY", worker_env)
                self.assertNotIn("CALLBENCH_GROQ_VOICE_KEY", worker_env)

    def test_worker_hard_deadline_blocks_stalled_headers_and_trickle_reads(self) -> None:
        secret = "gsk-speech-stalled-transport-secret"
        for mode in ("stall_headers", "trickle_headers", "trickle_body"):
            with (
                self.subTest(mode=mode),
                RawStallingSpeechServer(mode) as server,
                mock.patch.object(speech, "GROQ_SPEECH_URL", server.url),
            ):
                started = time.monotonic()
                with self.assertRaises(SpeechError) as ctx:
                    speech.synthesize_groq_speech("hello", "hannah", api_key=secret, timeout_s=0.25)
                elapsed = time.monotonic() - started
            self.assertEqual(ctx.exception.error_kind, "timeout")
            self.assertLess(elapsed, 2.0)
            self.assertNotIn(secret, str(ctx.exception))


class VoiceEndpointTests(unittest.TestCase):
    def setUp(self) -> None:
        speech.reset_process_voice_limiter()

    def tearDown(self) -> None:
        speech.reset_process_voice_limiter()

    def test_enabled_voice_returns_wav_no_store_and_exact_provider_contract(self) -> None:
        secret = "gsk-speech-test-secret-0001"
        wav = make_wav()
        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY=secret),
            FakeSpeechServer(wav_responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            for voice in ("hannah", "daniel", "autumn"):
                with self.subTest(voice=voice):
                    status, headers, raw = fixture.request(
                        "POST",
                        "/api/v1/voice",
                        body={"text": f"Hello {voice}.", "voice": voice},
                        headers={"Origin": "http://localhost:5173"},
                    )
                    self.assertEqual(status, 200, raw)
                    self.assertEqual(raw, wav)
                    self.assertEqual(headers["content-type"], "audio/wav")
                    self.assertEqual(headers["cache-control"], "no-store")
                    self.assertEqual(headers["x-content-type-options"], "nosniff")
                    self.assertEqual(headers["content-length"], str(len(wav)))
                    self.assertEqual(
                        headers["access-control-allow-origin"], "http://localhost:5173"
                    )
                    self.assertEqual(headers["vary"], "Origin")
                    self.assertNotIn(secret.encode("utf-8"), raw)
            self.assertEqual(len(fake.records), 3)
            for record, voice in zip(fake.records, ("hannah", "daniel", "autumn"), strict=True):
                self.assertEqual(record["path"], "/openai/v1/audio/speech")
                self.assertEqual(record["headers"]["authorization"], f"Bearer {secret}")
                self.assertEqual(record["headers"]["content-type"], "application/json")
                self.assertEqual(
                    record["body"],
                    {
                        "model": "canopylabs/orpheus-v1-english",
                        "input": f"Hello {voice}.",
                        "voice": voice,
                        "response_format": "wav",
                    },
                )

    def test_text_length_limit_and_strict_voice_names(self) -> None:
        secret = "gsk-speech-test-secret-0002"
        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY=secret),
            FakeSpeechServer(wav_responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            accepted = "a" * 200
            status, _headers, raw = fixture.request(
                "POST", "/api/v1/voice", body={"text": accepted, "voice": "daniel"}
            )
            self.assertEqual(status, 200, raw)
            self.assertEqual(fake.records[0]["body"]["input"], accepted)
            status, _headers, raw = fixture.request(
                "POST", "/api/v1/voice", body={"text": "a" * 201, "voice": "daniel"}
            )
            self.assertEqual(status, 400, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "invalid_request")
            self.assertEqual(len(fake.records), 1)

    def test_invalid_bodies_and_body_guards_do_not_call_upstream(self) -> None:
        secret = "gsk-speech-validation-secret-0003"
        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY=secret),
            FakeSpeechServer(wav_responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            bad_bodies: list[tuple[dict[str, Any], str]] = [
                ({}, "invalid_request"),
                ({"text": "hello"}, "invalid_request"),
                ({"voice": "hannah"}, "invalid_request"),
                ({"text": "hello", "voice": "Hannah"}, "invalid_request"),
                ({"text": "hello", "voice": "bogus"}, "invalid_request"),
                ({"text": "", "voice": "hannah"}, "invalid_request"),
                ({"text": "   ", "voice": "hannah"}, "invalid_request"),
                ({"text": 5, "voice": "hannah"}, "invalid_request"),
                ({"text": "hello", "voice": 5}, "invalid_request"),
                ({"text": "hello", "voice": "hannah", "model": "other-model"}, "invalid_request"),
                (
                    {"text": "hello", "voice": "hannah", "base_url": "https://evil.example"},
                    "invalid_request",
                ),
                (
                    {"text": "hello", "voice": "hannah", "api_key_env": "GROQ_API_KEY"},
                    "invalid_request",
                ),
                (
                    {"text": "hello", "voice": "hannah", "response_format": "mp3"},
                    "invalid_request",
                ),
                ({"text": "hello", "voice": "hannah", "api_key": secret}, "secret_rejected"),
                (
                    {"text": "hello", "voice": "hannah", "headers": {"X-Test": "1"}},
                    "invalid_headers",
                ),
            ]
            for body, expected_code in bad_bodies:
                with self.subTest(body=list(body.keys())):
                    status, _headers, raw = fixture.request("POST", "/api/v1/voice", body=body)
                    self.assertEqual(status, 400, raw)
                    self.assertEqual(fixture.json(status, raw)["code"], expected_code)
                    self.assertNotIn(secret.encode("utf-8"), raw)

            raw_bodies = [
                b"{not json",
                b"[]",
                b'{"text":"hello","voice":"hannah","timeout":NaN}',
                b'{"text":"\\ud800","voice":"hannah"}',
            ]
            for raw_body in raw_bodies:
                with self.subTest(raw_body=raw_body):
                    status, _headers, raw = fixture.request(
                        "POST", "/api/v1/voice", raw_body=raw_body
                    )
                    self.assertEqual(status, 400, raw)
                    self.assertEqual(fixture.json(status, raw)["code"], "invalid_json")

            host = f"127.0.0.1:{fixture.port}"
            status, _headers, raw = fixture.raw_request(
                "POST",
                "/api/v1/voice",
                [
                    ("Host", host),
                    ("Content-Type", "application/json"),
                    ("Content-Length", str(MAX_BODY_BYTES + 1)),
                ],
                b"",
            )
            self.assertEqual(status, 413, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "payload_too_large")
            self.assertEqual(fake.records, [])

    def test_host_origin_and_method_guards_on_voice(self) -> None:
        secret = "gsk-speech-guard-secret-0004"
        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY=secret),
            FakeSpeechServer(wav_responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            for headers, expected_code in (
                ({"Host": "evil.example"}, "forbidden_host"),
                ({"Origin": "https://localhost:5173"}, "forbidden_origin"),
                ({"Origin": "http://evil.example"}, "forbidden_origin"),
            ):
                with self.subTest(headers=headers):
                    status, _headers, raw = fixture.request(
                        "POST",
                        "/api/v1/voice",
                        body={"text": "hello", "voice": "hannah"},
                        headers=headers,
                    )
                    self.assertEqual(status, 403, raw)
                    self.assertEqual(fixture.json(status, raw)["code"], expected_code)
            status, _headers, _raw = fixture.request("GET", "/api/v1/voice")
            self.assertEqual(status, 404)
            status, _headers, raw = fixture.request("PUT", "/api/v1/voice", body={})
            self.assertEqual(status, 405, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "method_not_allowed")
            self.assertEqual(fake.records, [])

    def test_disabled_by_default_returns_503_without_key_or_upstream(self) -> None:
        with (
            without_env("CALLBENCH_GROQ_VOICE_KEY"),
            FakeSpeechServer(wav_responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            VoiceServerFixture(voice_provider=None) as fixture,
        ):
            status, headers, raw = fixture.request(
                "POST",
                "/api/v1/voice",
                body={"text": "hello", "voice": "hannah"},
            )
            self.assertEqual(status, 503, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["code"], "voice_disabled")
            self.assertEqual(payload["error_kind"], "voice_disabled")
            self.assertEqual(headers["cache-control"], "no-store")
            self.assertEqual(fake.records, [])
            status, _headers, health_raw = fixture.request("GET", "/api/v1/health")
            self.assertEqual(status, 200, health_raw)
            self.assertTrue(fixture.json(status, health_raw)["ok"])
            status, _headers, _raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={"session_id": "existing-behavior", "scenario": "free-sandbox"},
            )
            self.assertEqual(status, 201)
        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY="gsk-disabled-but-present-secret"),
            VoiceServerFixture(voice_provider=None) as fixture,
        ):
            status, _headers, raw = fixture.request(
                "POST", "/api/v1/voice", body={"text": "hello", "voice": "hannah"}
            )
            self.assertEqual(status, 503, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "voice_disabled")
            self.assertNotIn("CALLBENCH_GROQ_VOICE_KEY", os.environ)

    def test_startup_and_cli_require_voice_key_only_when_voice_enabled(self) -> None:
        with (
            env_with(GROQ_API_KEY="chat-only-must-not-enable-voice"),
            without_env("CALLBENCH_GROQ_VOICE_KEY"),
        ):
            with self.assertRaises(ValueError) as ctx:
                create_server("127.0.0.1", 0, voice_provider="groq")
            self.assertIn("CALLBENCH_GROQ_VOICE_KEY", str(ctx.exception))
            self.assertNotIn("chat-only-must-not-enable-voice", str(ctx.exception))
            result = run_cli(
                "serve",
                "--host",
                "127.0.0.1",
                "--port",
                "65530",
                "--voice-provider",
                "groq",
                env_override={
                    "CALLBENCH_GROQ_VOICE_KEY": None,
                    "GROQ_API_KEY": "chat-only-must-not-enable-voice",
                },
            )
            self.assertEqual(result.returncode, 2)
            self.assertIn("CALLBENCH_GROQ_VOICE_KEY", result.stderr)
            self.assertNotIn("chat-only-must-not-enable-voice", result.stderr)
            self.assertNotIn("Traceback", result.stderr)
            with VoiceServerFixture(voice_provider=None) as fixture:
                status, _headers, _raw = fixture.request("GET", "/api/v1/health")
                self.assertEqual(status, 200)

        secret = "gsk-cli-startup-secret-0005"
        with env_with(CALLBENCH_GROQ_VOICE_KEY=secret):
            with self.assertRaises(ValueError):
                create_server("127.0.0.1", 0, voice_provider="other")
            with VoiceServerFixture(voice_provider="groq") as fixture:
                status, _headers, raw = fixture.request("GET", "/api/v1/health")
                self.assertEqual(status, 200, raw)
                self.assertNotIn(secret.encode("utf-8"), raw)
                self.assertNotIn("CALLBENCH_GROQ_VOICE_KEY", os.environ)
        help_result = run_cli("serve", "--help")
        self.assertEqual(help_result.returncode, 0)
        self.assertIn("--voice-provider", help_result.stdout)
        invalid_choice = run_cli(
            "serve", "--host", "127.0.0.1", "--port", "65530", "--voice-provider", "other"
        )
        self.assertEqual(invalid_choice.returncode, 2)

    def test_voice_key_is_isolated_from_discovery_sessions_suites_and_env_mapping(
        self,
    ) -> None:
        voice_secret = "gsk-voice-isolation-secret-0016"
        chat_secret = "gsk-chat-independent-secret-0017"
        with (
            env_with(
                CALLBENCH_GROQ_VOICE_KEY=voice_secret,
                GROQ_API_KEY=chat_secret,
            ),
            FakeSpeechServer(wav_responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            self.assertNotIn("CALLBENCH_GROQ_VOICE_KEY", os.environ)
            self.assertEqual(os.environ.get("GROQ_API_KEY"), chat_secret)

            status, _headers, raw = fixture.request("GET", "/api/v1/providers")
            self.assertEqual(status, 200, raw)
            providers_doc = fixture.json(status, raw)
            self.assertEqual(len(providers_doc["providers"]), len(PROVIDER_PRESETS))
            self.assertEqual(
                {item["id"] for item in providers_doc["providers"]},
                set(PROVIDER_PRESETS),
            )
            self.assertNotIn(b'"voice"', raw)
            self.assertNotIn(voice_secret.encode("utf-8"), raw)
            groq_doc = next(item for item in providers_doc["providers"] if item["id"] == "groq")
            self.assertTrue(groq_doc["env_configured"])
            self.assertEqual(groq_doc["default_api_key_env"], "GROQ_API_KEY")

            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={
                    "session_id": "chat-session",
                    "agent_mode": "live-endpoint",
                    "provider": "groq",
                    "model": "test-model",
                },
            )
            self.assertEqual(status, 201, raw)
            self.assertNotIn(voice_secret.encode("utf-8"), raw)
            self.assertNotIn(chat_secret.encode("utf-8"), raw)
            fixture.request("DELETE", "/api/v1/sessions/chat-session")

            status, _headers, raw = fixture.request(
                "POST", "/api/v1/voice", body={"text": "hello", "voice": "hannah"}
            )
            self.assertEqual(status, 200, raw)
            self.assertEqual(fake.records[-1]["headers"]["authorization"], f"Bearer {voice_secret}")

            for path, body in (
                (
                    "/api/v1/sessions",
                    {"agent_mode": "builtin-honest", "api_key_env": "CALLBENCH_GROQ_VOICE_KEY"},
                ),
                (
                    "/api/v1/sessions",
                    {
                        "agent_mode": "live-endpoint",
                        "base_url": "https://gateway.example.test/v1",
                        "model": "test-model",
                        "api_key_env": "CALLBENCH_GROQ_VOICE_KEY",
                    },
                ),
                (
                    "/api/v1/runs/live",
                    {"mode": "builtin-pair", "api_key_env": "CALLBENCH_GROQ_VOICE_KEY"},
                ),
            ):
                with self.subTest(path=path, body=body):
                    status, _headers, raw = fixture.request("POST", path, body=body)
                    self.assertEqual(status, 400, raw)
                    self.assertEqual(fixture.json(status, raw)["code"], "invalid_api_key_env")
                    self.assertNotIn(voice_secret.encode("utf-8"), raw)

        with (
            env_with(GROQ_API_KEY=chat_secret),
            without_env("CALLBENCH_GROQ_VOICE_KEY"),
        ):
            with self.assertRaises(ValueError) as chat_only_ctx:
                create_server("127.0.0.1", 0, voice_provider="groq")
            self.assertIn("CALLBENCH_GROQ_VOICE_KEY", str(chat_only_ctx.exception))

        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY=voice_secret),
            FakeSpeechServer(wav_responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            without_env("GROQ_API_KEY"),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            self.assertNotIn("CALLBENCH_GROQ_VOICE_KEY", os.environ)
            status, _headers, raw = fixture.request("GET", "/api/v1/providers")
            self.assertEqual(status, 200, raw)
            providers_doc = fixture.json(status, raw)
            groq_doc = next(item for item in providers_doc["providers"] if item["id"] == "groq")
            self.assertFalse(groq_doc["env_configured"])
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={
                    "agent_mode": "live-endpoint",
                    "provider": "groq",
                    "model": "test-model",
                },
            )
            self.assertEqual(status, 400, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["code"], "config_error")
            self.assertIn("GROQ_API_KEY", payload["error"])
            self.assertNotIn(voice_secret, raw.decode("utf-8"))
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/sessions",
                body={
                    "agent_mode": "live-endpoint",
                    "base_url": "https://gateway.example.test/v1",
                    "model": "test-model",
                    "api_key_env": "CALLBENCH_GROQ_VOICE_KEY",
                },
            )
            self.assertEqual(status, 400, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "invalid_api_key_env")
            status, _headers, raw = fixture.request(
                "POST",
                "/api/v1/runs/live",
                body={
                    "mode": "live-endpoint",
                    "provider": "groq",
                    "model": "test-model",
                },
            )
            self.assertEqual(status, 400, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["code"], "config_error")
            self.assertIn("GROQ_API_KEY", payload["error"])
            self.assertNotIn(voice_secret, raw.decode("utf-8"))

    def test_redaction_never_reads_voice_credentials(self) -> None:
        from argparse import Namespace

        from callbench.cli import _resolved_cli_secret
        from callbench.live_runner import run_live_attempt

        for alias in (speech.VOICE_API_KEY_ENV, "CallBench_Groq_Voice_Key"):
            adapter = mock.Mock()
            adapter.config = AdapterConfig(
                base_url="https://gateway.example.test/v1", model_id="test-model", api_key_env=alias
            )
            with self.subTest(alias=alias), mock.patch.object(os.environ, "get") as lookup:
                self.assertIsNone(_resolved_cli_secret(Namespace(api_key_env=alias)))
                with self.assertRaisesRegex(AdapterError, "reserved voice"):
                    run_live_attempt("slot-lost", adapter)
                lookup.assert_not_called()
                self.assertEqual(adapter.method_calls, [])

    def test_chat_rejects_windows_voice_key_aliases(self) -> None:
        url = "https://gateway.example.test/v1"
        with env_with(CALLBENCH_GROQ_VOICE_KEY="dummy-voice-only"):
            for alias in ("callbench_groq_voice_key", "CallBench_Groq_Voice_Key"):
                with self.subTest(alias=alias):
                    with self.assertRaises(ValueError):
                        normalize_approved_endpoints([f"{url}={alias}"])
                    with self.assertRaises(AdapterError):
                        effective_api_key_env(None, alias)
                    with self.assertRaises(AdapterError):
                        OpenAICompatAdapter(
                            AdapterConfig(base_url=url, model_id="test-model", api_key_env=alias)
                        )

    def test_reserved_voice_env_is_rejected_by_chat_config_resolvers(self) -> None:
        secret = "gsk-reserved-voice-env-cli-secret"
        with self.assertRaises(ValueError):
            normalize_approved_endpoints(
                [(f"https://gateway.example.test/v1={speech.VOICE_API_KEY_ENV}")]
            )
        result = run_cli(
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            "65530",
            "--allow-endpoint",
            f"https://gateway.example.test/v1={speech.VOICE_API_KEY_ENV}",
            env_override={
                "CALLBENCH_GROQ_VOICE_KEY": secret,
                "GROQ_API_KEY": None,
            },
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("reserved voice credential", result.stderr)
        self.assertNotIn(secret, result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        with self.assertRaises(AdapterError):
            effective_api_key_env(None, speech.VOICE_API_KEY_ENV)
        with self.assertRaises(AdapterError):
            resolve_adapter_config(
                provider_id=None,
                base_url="https://gateway.example.test/v1",
                model_id="test-model",
                api_key_env=speech.VOICE_API_KEY_ENV,
            )
        with self.assertRaises(AdapterError):
            OpenAICompatAdapter(
                AdapterConfig(
                    base_url="https://gateway.example.test/v1",
                    model_id="test-model",
                    api_key_env=speech.VOICE_API_KEY_ENV,
                )
            )

    def test_cli_serve_starts_with_voice_enabled_without_deepseek_key(self) -> None:
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        probe.bind(("127.0.0.1", 0))
        port = int(probe.getsockname()[1])
        probe.close()
        secret = "gsk-cli-start-only-secret-0006"
        env = os.environ.copy()
        env["PYTHONPATH"] = str(SRC) + (
            os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
        )
        env.pop("DEEPSEEK_API_KEY", None)
        env.pop("GROQ_API_KEY", None)
        env.pop("CALLBENCH_GROQ_VOICE_KEY", None)
        env["CALLBENCH_GROQ_VOICE_KEY"] = secret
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
                "--voice-provider",
                "groq",
            ],
            cwd=ROOT,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            deadline = time.monotonic() + 10
            payload: dict[str, Any] | None = None
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    break
                try:
                    with urllib.request.urlopen(
                        f"http://127.0.0.1:{port}/api/v1/health", timeout=0.5
                    ) as response:
                        raw = response.read()
                        self.assertNotIn(secret.encode("utf-8"), raw)
                        parsed: Any = json.loads(raw.decode("utf-8"))
                        if isinstance(parsed, dict):
                            payload = parsed
                            break
                except OSError:
                    time.sleep(0.1)
            self.assertIsNotNone(payload)
            assert payload is not None
            self.assertTrue(payload["ok"])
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

    def test_upstream_http_error_is_sanitized_without_secret_or_body_leak(self) -> None:
        secret = "gsk-speech-upstream-secret-0007"
        marker = "RAW-UPSTREAM-PROVIDER-DETAIL"

        def responder(_record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            body = json.dumps({"error": f"invalid api key {secret} {marker}", "code": "bad_key"})
            return 401, {"Content-Type": "application/json"}, body.encode("utf-8")

        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY=secret),
            FakeSpeechServer(responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            status, headers, raw = fixture.request(
                "POST", "/api/v1/voice", body={"text": "hello", "voice": "hannah"}
            )
            self.assertEqual(status, 502, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["code"], "voice_upstream_error")
            self.assertEqual(payload["error_kind"], "voice_upstream_error")
            self.assertEqual(payload["error"], "Voice provider request failed.")
            self.assertEqual(headers["cache-control"], "no-store")
            text = raw.decode("utf-8")
            for leaked in (secret, marker, "invalid api key", "bad_key", "401"):
                self.assertNotIn(leaked, text)
            self.assertEqual(len(fake.records), 1)
            status, _headers, raw = fixture.request(
                "POST", "/api/v1/voice", body={"text": "hello", "voice": "hannah"}
            )
            self.assertEqual(status, 502, raw)
            self.assertEqual(fixture.json(status, raw)["code"], "voice_upstream_error")

    def test_redirects_are_denied_without_following(self) -> None:
        secret = "gsk-speech-redirect-secret-0008"
        holder: dict[str, FakeSpeechServer] = {}
        redirect_codes = [301, 302, 303, 307, 308]

        def responder(record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            if record["path"] == "/redirect-target":
                return 200, {"Content-Type": "audio/wav"}, make_wav()
            redirect_code = redirect_codes[len(holder["fake"].records) - 1]
            return (
                redirect_code,
                {"Location": holder["fake"].origin + "/redirect-target"},
                f"redirecting {secret}".encode(),
            )

        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY=secret),
            FakeSpeechServer(responder) as fake,
        ):
            holder["fake"] = fake
            with (
                mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
                VoiceServerFixture(voice_provider="groq") as fixture,
            ):
                for redirect_code in redirect_codes:
                    with self.subTest(redirect_code=redirect_code):
                        status, _headers, raw = fixture.request(
                            "POST", "/api/v1/voice", body={"text": "hello", "voice": "hannah"}
                        )
                        self.assertEqual(status, 502, raw)
                        payload = fixture.json(status, raw)
                        self.assertEqual(payload["code"], "voice_upstream_error")
                        self.assertEqual(payload["error"], "Voice provider request failed.")
                        self.assertNotIn(secret.encode("utf-8"), raw)
                        self.assertNotIn(b"redirect-target", raw)
            self.assertEqual(len(fake.records), len(redirect_codes))
            self.assertTrue(all(r["path"] == "/openai/v1/audio/speech" for r in fake.records))

    def test_invalid_upstream_audio_is_rejected_without_echo(self) -> None:
        secret = "gsk-speech-invalid-audio-secret-0009"
        marker = b"<html>upstream-error-body</html>"
        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY=secret),
            FakeSpeechServer(lambda _record: (200, {"Content-Type": "audio/wav"}, marker)) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            status, _headers, raw = fixture.request(
                "POST", "/api/v1/voice", body={"text": "hello", "voice": "hannah"}
            )
            self.assertEqual(status, 502, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["code"], "voice_upstream_error")
            self.assertEqual(payload["error"], "Voice provider returned invalid audio.")
            self.assertNotIn(marker, raw)
            self.assertNotIn(secret.encode("utf-8"), raw)

    def test_oversized_upstream_response_is_rejected(self) -> None:
        secret = "gsk-speech-oversize-secret-0010"
        wav = make_wav()
        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY=secret),
            FakeSpeechServer(lambda _record: (200, {"Content-Type": "audio/wav"}, wav)) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            mock.patch.object(speech, "MAX_VOICE_RESPONSE_BYTES", 64),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            status, _headers, raw = fixture.request(
                "POST", "/api/v1/voice", body={"text": "hello", "voice": "hannah"}
            )
            self.assertEqual(status, 502, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["code"], "voice_upstream_error")
            self.assertEqual(payload["error"], "Voice provider request failed.")
            self.assertNotIn(secret.encode("utf-8"), raw)

    def test_upstream_timeout_and_network_failure_are_sanitized(self) -> None:
        secret = "gsk-speech-timeout-secret-0011"

        def slow_responder(_record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            time.sleep(0.8)
            return 200, {"Content-Type": "audio/wav"}, make_wav()

        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY=secret),
            FakeSpeechServer(slow_responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            mock.patch.object(speech, "VOICE_TIMEOUT_S", 0.2),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            started = time.monotonic()
            status, _headers, raw = fixture.request(
                "POST", "/api/v1/voice", body={"text": "hello", "voice": "hannah"}
            )
            elapsed = time.monotonic() - started
            self.assertEqual(status, 504, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["code"], "voice_timeout")
            self.assertEqual(payload["error_kind"], "voice_timeout")
            self.assertEqual(payload["error"], "Voice provider request timed out.")
            self.assertNotIn(secret.encode("utf-8"), raw)
            self.assertNotIn(b"Traceback", raw)
            self.assertLess(elapsed, 2.0)

        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY=secret),
            FakeSpeechServer(lambda _record: None) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            status, _headers, raw = fixture.request(
                "POST", "/api/v1/voice", body={"text": "hello", "voice": "hannah"}
            )
            self.assertEqual(status, 502, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["code"], "voice_upstream_error")
            self.assertEqual(payload["error"], "Voice provider request failed.")
            self.assertNotIn(secret.encode("utf-8"), raw)

    def test_consumed_key_is_private_and_unexpected_errors_are_safe(self) -> None:
        secret = "gsk-speech-runtime-secret-0012"
        chat_secret = "gsk-chat-runtime-secret-0012b"
        with (
            env_with(
                CALLBENCH_GROQ_VOICE_KEY=secret,
                GROQ_API_KEY=chat_secret,
            ),
            FakeSpeechServer(wav_responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            self.assertNotIn("CALLBENCH_GROQ_VOICE_KEY", os.environ)
            self.assertEqual(os.environ.get("GROQ_API_KEY"), chat_secret)
            for replacement in (None, "gsk-rogue-replacement-secret"):
                if replacement is None:
                    os.environ.pop("CALLBENCH_GROQ_VOICE_KEY", None)
                else:
                    os.environ["CALLBENCH_GROQ_VOICE_KEY"] = replacement
                status, _headers, raw = fixture.request(
                    "POST", "/api/v1/voice", body={"text": "hello", "voice": "hannah"}
                )
                self.assertEqual(status, 200, raw)
                self.assertEqual(fake.records[-1]["headers"]["authorization"], f"Bearer {secret}")
                self.assertNotIn(chat_secret.encode("utf-8"), raw)
                self.assertNotIn(b"rogue-replacement", raw)
            self.assertEqual(len(fake.records), 2)

            with mock.patch(
                "callbench.server.synthesize_groq_speech",
                side_effect=RuntimeError(f"boom {secret} C:\\internal\\path"),
            ):
                status, _headers, raw = fixture.request(
                    "POST", "/api/v1/voice", body={"text": "hello", "voice": "hannah"}
                )
            self.assertEqual(status, 500, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["code"], "internal_error")
            self.assertEqual(payload["error"], "internal server error")
            text = raw.decode("utf-8")
            for leaked in (secret, "boom", "RuntimeError", "internal\\path"):
                self.assertNotIn(leaked, text)
            self.assertFalse(speech._PROCESS_VOICE_LIMITER.in_flight)

    def test_timed_out_voice_attempt_frees_process_slot(self) -> None:
        secret = "gsk-speech-freed-slot-secret-0018"
        entered = threading.Event()
        release = threading.Event()
        calls = {"count": 0}

        def responder(_record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            calls["count"] += 1
            if calls["count"] == 1:
                entered.set()
                release.wait(timeout=5.0)
            return 200, {"Content-Type": "audio/wav"}, make_wav()

        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY=secret),
            FakeSpeechServer(responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            try:
                with mock.patch.object(speech, "VOICE_TIMEOUT_S", 0.25):
                    status, _headers, raw = fixture.request(
                        "POST", "/api/v1/voice", body={"text": "first", "voice": "hannah"}
                    )
                self.assertEqual(status, 504, raw)
                self.assertTrue(entered.is_set())
                self.assertFalse(speech._PROCESS_VOICE_LIMITER.in_flight)
                self.assertEqual(speech._PROCESS_VOICE_LIMITER.total_attempts, 1)
            finally:
                release.set()
            with mock.patch.object(speech, "VOICE_TIMEOUT_S", 5.0):
                status, _headers, raw = fixture.request(
                    "POST", "/api/v1/voice", body={"text": "second", "voice": "hannah"}
                )
            self.assertEqual(status, 200, raw)
            self.assertEqual(raw, make_wav())
            self.assertFalse(speech._PROCESS_VOICE_LIMITER.in_flight)
            self.assertEqual(speech._PROCESS_VOICE_LIMITER.total_attempts, 2)
            self.assertEqual(len(fake.records), 2)

    def test_rate_limit_is_six_per_minute_process_wide(self) -> None:
        secret = "gsk-speech-rate-secret-0013"
        with (
            FakeSpeechServer(wav_responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
        ):
            with env_with(CALLBENCH_GROQ_VOICE_KEY=secret):
                fixture_a = VoiceServerFixture(voice_provider="groq")
            with env_with(CALLBENCH_GROQ_VOICE_KEY=secret):
                fixture_b = VoiceServerFixture(voice_provider="groq")
            with fixture_a, fixture_b:
                for index in range(6):
                    status, _headers, raw = fixture_a.request(
                        "POST",
                        "/api/v1/voice",
                        body={"text": f"hello {index}", "voice": "hannah"},
                    )
                    self.assertEqual(status, 200, raw)
                self.assertEqual(len(fake.records), 6)
                for fixture in (fixture_a, fixture_b):
                    status, _headers, raw = fixture.request(
                        "POST", "/api/v1/voice", body={"text": "one too many", "voice": "hannah"}
                    )
                    self.assertEqual(status, 429, raw)
                    payload = fixture.json(status, raw)
                    self.assertEqual(payload["code"], "voice_rate_limited")
                    self.assertEqual(payload["error_kind"], "voice_rate_limited")
                self.assertEqual(len(fake.records), 6)

    def test_one_concurrent_attempt_process_wide_and_busy_not_counted(self) -> None:
        secret = "gsk-speech-concurrency-secret-0014"
        entered = threading.Event()
        release = threading.Event()
        calls = {"count": 0}

        def responder(_record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            calls["count"] += 1
            if calls["count"] == 1:
                entered.set()
                release.wait(timeout=5.0)
            return 200, {"Content-Type": "audio/wav"}, make_wav()

        with (
            FakeSpeechServer(responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
        ):
            with env_with(CALLBENCH_GROQ_VOICE_KEY=secret):
                fixture_a = VoiceServerFixture(voice_provider="groq")
            with env_with(CALLBENCH_GROQ_VOICE_KEY=secret):
                fixture_b = VoiceServerFixture(voice_provider="groq")
            with fixture_a, fixture_b:
                first_result: list[tuple[int, dict[str, str], bytes]] = []

                def run_first() -> None:
                    first_result.append(
                        fixture_a.request(
                            "POST", "/api/v1/voice", body={"text": "first", "voice": "hannah"}
                        )
                    )

                worker = threading.Thread(target=run_first, daemon=True)
                worker.start()
                try:
                    self.assertTrue(entered.wait(timeout=5.0))
                    status, _headers, raw = fixture_b.request(
                        "POST", "/api/v1/voice", body={"text": "second", "voice": "hannah"}
                    )
                    self.assertEqual(status, 429, raw)
                    payload = fixture_b.json(status, raw)
                    self.assertEqual(payload["code"], "voice_busy")
                    self.assertEqual(payload["error_kind"], "voice_busy")
                    self.assertEqual(len(fake.records), 1)
                finally:
                    release.set()
                    worker.join(timeout=5.0)
                self.assertFalse(worker.is_alive())
                self.assertEqual(len(first_result), 1)
                self.assertEqual(first_result[0][0], 200, first_result[0][2])
                self.assertEqual(first_result[0][2], make_wav())
                self.assertEqual(speech._PROCESS_VOICE_LIMITER.total_attempts, 1)

                for index in range(5):
                    status, _headers, raw = fixture_b.request(
                        "POST",
                        "/api/v1/voice",
                        body={"text": f"after {index}", "voice": "hannah"},
                    )
                    self.assertEqual(status, 200, raw)
                status, _headers, raw = fixture_b.request(
                    "POST", "/api/v1/voice", body={"text": "seventh", "voice": "hannah"}
                )
                self.assertEqual(status, 429, raw)
                self.assertEqual(fixture_b.json(status, raw)["code"], "voice_rate_limited")
                self.assertEqual(len(fake.records), 6)

    def test_sixty_attempts_per_process_maximum(self) -> None:
        secret = "gsk-speech-quota-secret-0015"
        steps = iter(range(10_000))

        def fake_clock() -> float:
            return next(steps) * 61.0

        limiter = VoiceLimiter(clock=fake_clock)
        with (
            env_with(CALLBENCH_GROQ_VOICE_KEY=secret),
            FakeSpeechServer(wav_responder) as fake,
            mock.patch.object(speech, "GROQ_SPEECH_URL", fake.url),
            mock.patch.object(speech, "_PROCESS_VOICE_LIMITER", limiter),
            VoiceServerFixture(voice_provider="groq") as fixture,
        ):
            for index in range(60):
                status, _headers, raw = fixture.request(
                    "POST",
                    "/api/v1/voice",
                    body={"text": f"hello {index}", "voice": "hannah"},
                )
                self.assertEqual(status, 200, (index, raw))
            self.assertEqual(len(fake.records), 60)
            status, _headers, raw = fixture.request(
                "POST", "/api/v1/voice", body={"text": "one too many", "voice": "hannah"}
            )
            self.assertEqual(status, 429, raw)
            payload = fixture.json(status, raw)
            self.assertEqual(payload["code"], "voice_quota_exhausted")
            self.assertEqual(payload["error_kind"], "voice_quota_exhausted")
            self.assertEqual(len(fake.records), 60)
            self.assertEqual(limiter.total_attempts, 60)


if __name__ == "__main__":
    unittest.main()
