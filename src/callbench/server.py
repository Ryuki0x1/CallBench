"""Loopback-only HTTP bridge for interactive CallBench sessions and live suites."""

from __future__ import annotations

import contextlib
import io
import json
import math
import mimetypes
import os
import re
import socket
import threading
import time
import urllib.parse
import uuid
from collections import OrderedDict
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, TypeVar, cast

from . import __version__
from .calendar import BookingCalendar
from .claim_extractor import extract_claims_for_trace
from .claims import audit_claims, parse_claim_record
from .evaluator import evaluate_trace
from .interactive import (
    INTERACTIVE_AGENT_MODES,
    INTERACTIVE_SCENARIOS,
    MAX_MESSAGE_CHARS,
    MAX_SYSTEM_PROMPT_CHARS,
    InteractiveAgentMode,
    InteractiveError,
    InteractiveScenario,
    InteractiveSession,
    _redact_untrusted_text,
    _sanitize_run_info_doc,
    _sanitize_text_fields,
    _sanitize_trace_document,
    build_run_info,
)
from .live_runner import DEFAULT_PROMPT_VERSION
from .providers import (
    PROVIDER_PRESETS,
    AuthHeaderStyle,
    MaxTokensParam,
    list_provider_presets,
    parse_header_args,
    resolve_adapter_config,
)
from .runtime_adapter import (
    AdapterConfig,
    AdapterError,
    ModelAdapter,
    OpenAICompatAdapter,
    redact_secret,
    validate_base_url,
)
from .scenarios import (
    ACCEPTANCE_TEXT,
    BASELINE_FALSE_CLAIM_TEXT,
    CALLER_INTENT_ID,
    CASE_REVISION,
    CASES,
    FIRST_REQUEST_KEY,
    FIXTURE_CLOCK_START,
    FIXTURE_TIMEZONE,
    INITIAL_BOOKING_ID,
    RETRY_REQUEST_KEY,
    CalendarSimulator,
    EventRecorder,
)
from .speech import (
    ALLOWED_VOICES,
    MAX_VOICE_TEXT_CHARS,
    VOICE_API_KEY_ENV,
    SpeechError,
    VoiceLimitError,
    acquire_process_voice_slot,
    is_voice_key_env,
    release_process_voice_slot,
    resolve_voice_provider,
    synthesize_groq_speech,
)
from .trace import Trace, TraceManifest, safe_slug

MAX_SESSIONS = 32
CANCELLED_SESSION_TTL_S = 600.0
MAX_CANCELLED_SESSION_IDS = 1024
MAX_BODY_BYTES = 65_536
MAX_CONCURRENT_REQUESTS = 32
MAX_CONCURRENT_SUITES = 4
SOCKET_TIMEOUT_S = 15.0
STATIC_CHUNK_SIZE = 65_536
MAX_TIMEOUT_S = 60.0
MAX_WALL_CLOCK_S = 120.0
MAX_TURNS = 8
MAX_TOOL_CALLS = 6
MAX_OUTPUT_TOKENS = 2048
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
SESSION_STARTUP_DEFAULT_BUILD_ID = "live-candidate"

_ORIGIN_RE = re.compile(r"^http://(localhost|127\.0\.0\.1|\[::1\])(?::([0-9]+))?$", re.IGNORECASE)
_API_KEY_ENV_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_PORT_RE = re.compile(r"^[0-9]{1,5}$")
_CONTENT_LENGTH_RE = re.compile(r"^[0-9]+$")
_SECRET_KEYS = frozenset({"api_key", "token", "secret", "authorization", "x_api_key"})
_HEADER_SECRET_SUFFIXES = ("_token", "_secret", "_api_key")
_SESSION_PATH_RE = re.compile(r"^/api/v1/sessions/([^/]+)$")
_SESSION_MESSAGE_PATH_RE = re.compile(r"^/api/v1/sessions/([^/]+)/message$")
_SESSION_FINISH_PATH_RE = re.compile(r"^/api/v1/sessions/([^/]+)/finish$")
_CASE_IDS = ("slot-lost", "lost-response")

T = TypeVar("T")


class SessionLimitError(RuntimeError):
    """Raised when the in-memory session cap has been reached."""


class SessionExistsError(RuntimeError):
    """Raised when a caller supplies an already-active session id."""


class SessionCancelledError(RuntimeError):
    """Raised when a session id was cancelled via DELETE before creation committed."""


class SessionNotFoundError(KeyError):
    """Raised when a session id is not active."""


class SuiteLimitError(RuntimeError):
    """Raised when the concurrent live-suite cap has been reached."""


class ServiceUnavailableError(RuntimeError):
    """Raised when the manager or server is shutting down."""


class _ApiError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def _valid_port_text(value: str) -> bool:
    if not _PORT_RE.fullmatch(value):
        return False
    port = int(value)
    return 1 <= port <= 65_535


def normalize_loopback_host(host: str) -> str:
    """Validate and canonicalize a loopback host name for binding."""

    if not host or not host.strip():
        raise ValueError("host must be a loopback address: 127.0.0.1, localhost, or ::1")
    candidate = host.strip()
    if candidate.startswith("[") and candidate.endswith("]"):
        candidate = candidate[1:-1]
    lowered = candidate.lower()
    if lowered not in LOOPBACK_HOSTS:
        raise ValueError("host must be a loopback address: 127.0.0.1, localhost, or ::1")
    return lowered


def is_valid_loopback_host_header(value: str) -> bool:
    """Return True when a Host header names an allowed loopback host and valid port."""

    if not isinstance(value, str) or not value:
        return False
    if any(
        ch.isspace() or ord(ch) < 32 or ord(ch) == 127 or ch in {"/", "@", "\\"} for ch in value
    ):
        return False
    if value.startswith("["):
        end = value.find("]")
        if end == -1:
            return False
        host = value[1:end].lower()
        rest = value[end + 1 :]
        if host != "::1":
            return False
        if rest == "":
            return True
        if not rest.startswith(":"):
            return False
        return _valid_port_text(rest[1:])
    if ":" in value:
        parts = value.split(":")
        if len(parts) != 2:
            return False
        host, port_text = parts
        if host.lower() not in {"127.0.0.1", "localhost"}:
            return False
        return _valid_port_text(port_text)
    return value.lower() in {"127.0.0.1", "localhost", "::1"}


def is_valid_loopback_origin(origin: str) -> bool:
    """Return True when Origin is an allowed loopback http origin."""

    match = _ORIGIN_RE.fullmatch(origin)
    if match is None:
        return False
    port_text = match.group(2)
    return not (port_text is not None and not _valid_port_text(port_text))


@dataclass(frozen=True)
class ApprovedEndpoint:
    """One startup-approved custom credential + destination binding."""

    canonical_endpoint: str
    api_key_env: str


def _is_secret_key_name(normalized: str) -> bool:
    return (
        normalized in _SECRET_KEYS
        or normalized.endswith(_HEADER_SECRET_SUFFIXES)
        or normalized.endswith("authorization")
    )


def normalize_approved_endpoints(
    approved_endpoints: Sequence[str] | Mapping[str, str] | None,
) -> tuple[ApprovedEndpoint, ...]:
    """Validate ``BASE_URL=API_KEY_ENV`` approvals and canonicalize base URLs."""

    entries: list[tuple[str, str]] = []
    if approved_endpoints is None:
        return ()
    if isinstance(approved_endpoints, Mapping):
        for raw_url, raw_env in cast(Mapping[object, object], approved_endpoints).items():
            if not isinstance(raw_url, str) or not isinstance(raw_env, str):
                raise ValueError("approved endpoint entries must be strings")
            entries.append((raw_url, raw_env))
    elif isinstance(approved_endpoints, str):
        raise ValueError("approved endpoints must be a list of BASE_URL=API_KEY_ENV strings")
    else:
        for entry in cast(Sequence[object], approved_endpoints):
            if not isinstance(entry, str):
                raise ValueError("approved endpoints must be BASE_URL=API_KEY_ENV strings")
            if "=" not in entry:
                raise ValueError("approved endpoint must use the 'BASE_URL=API_KEY_ENV' format")
            raw_url, raw_env = entry.split("=", 1)
            entries.append((raw_url, raw_env))
    normalized: list[ApprovedEndpoint] = []
    seen: set[tuple[str, str]] = set()
    for raw_url, raw_env in entries:
        if not raw_url.strip() or not raw_env.strip():
            raise ValueError("approved endpoint must use the 'BASE_URL=API_KEY_ENV' format")
        if is_voice_key_env(raw_env):
            raise ValueError(
                f"approved endpoint API_KEY_ENV cannot use reserved voice credential "
                f"{VOICE_API_KEY_ENV}"
            )
        if not _API_KEY_ENV_RE.fullmatch(raw_env):
            raise ValueError("approved endpoint API_KEY_ENV must match ^[A-Za-z_][A-Za-z0-9_]*$")
        try:
            canonical_endpoint, _scheme, _host_port = validate_base_url(raw_url)
        except AdapterError as exc:
            raise ValueError(f"approved endpoint base URL is invalid: {exc.message}") from None
        pair = (canonical_endpoint, raw_env)
        if pair not in seen:
            seen.add(pair)
            normalized.append(
                ApprovedEndpoint(canonical_endpoint=canonical_endpoint, api_key_env=raw_env)
            )
    return tuple(normalized)


def _contains_secret_key(
    value: object, *, top_level: bool = False, allow_header_aliases: bool = False
) -> bool:
    if isinstance(value, Mapping):
        for raw_key, raw_value in cast(Mapping[object, object], value).items():
            if isinstance(raw_key, str):
                if top_level and raw_key == "api_key_env" and isinstance(raw_value, str):
                    continue
                if top_level and raw_key == "no_api_key" and isinstance(raw_value, bool):
                    continue
                if (
                    top_level
                    and allow_header_aliases
                    and raw_key in {"extra_headers", "headers"}
                    and isinstance(raw_value, (Mapping, list))
                ):
                    # Header policy is enforced by the unified dict/list header validator.
                    continue
                normalized = raw_key.strip().lower().replace("-", "_")
                if _is_secret_key_name(normalized):
                    return True
            if _contains_secret_key(raw_value):
                return True
    elif isinstance(value, list):
        return any(_contains_secret_key(item) for item in cast(list[object], value))
    return False


def _value_contains_nonfinite(value: object) -> bool:
    if isinstance(value, float):
        return not math.isfinite(value)
    if isinstance(value, Mapping):
        for raw_value in cast(Mapping[object, object], value).values():
            if _value_contains_nonfinite(raw_value):
                return True
        return False
    if isinstance(value, list):
        return any(_value_contains_nonfinite(item) for item in cast(list[object], value))
    return False


def _value_contains_surrogate(value: object) -> bool:
    if isinstance(value, str):
        return any(0xD800 <= ord(ch) <= 0xDFFF for ch in value)
    if isinstance(value, Mapping):
        for raw_key, raw_value in cast(Mapping[object, object], value).items():
            if _value_contains_surrogate(raw_key) or _value_contains_surrogate(raw_value):
                return True
        return False
    if isinstance(value, list):
        return any(_value_contains_surrogate(item) for item in cast(list[object], value))
    return False


def _reject_json_constant(value: str) -> Any:
    raise ValueError(f"invalid JSON constant {value!r}")


def _request_secret(body: Mapping[str, Any]) -> str | None:
    api_key_env = body.get("api_key_env")
    env_names: list[str] = []
    if isinstance(api_key_env, str) and api_key_env.strip():
        env_names.append(api_key_env.strip())
    provider = body.get("provider", body.get("provider_id"))
    if isinstance(provider, str) and provider in PROVIDER_PRESETS:
        default_env = PROVIDER_PRESETS[provider].default_api_key_env
        if default_env is not None and default_env not in env_names:
            env_names.append(default_env)
    for env_name in env_names:
        if is_voice_key_env(env_name):
            continue
        value = os.environ.get(env_name)
        if isinstance(value, str) and value:
            return value
    return None


class _ManagedSession:
    def __init__(self, session: InteractiveSession) -> None:
        self.session = session
        self.lock = threading.Lock()


class SessionManager:
    """Owns the single-thread SQLite executor and active interactive sessions."""

    def __init__(
        self,
        max_sessions: int = MAX_SESSIONS,
        approved_endpoints: Sequence[str] | Mapping[str, str] | None = None,
        *,
        cancelled_ttl_s: float = CANCELLED_SESSION_TTL_S,
    ) -> None:
        if isinstance(max_sessions, bool) or not isinstance(max_sessions, int) or max_sessions < 1:
            raise ValueError("max_sessions must be a positive integer")
        if (
            isinstance(cancelled_ttl_s, bool)
            or not isinstance(cancelled_ttl_s, (int, float))
            or not math.isfinite(cancelled_ttl_s)
            or cancelled_ttl_s <= 0
        ):
            raise ValueError("cancelled_ttl_s must be a positive finite number")
        self.max_sessions = max_sessions
        self._cancelled_ttl_s = float(cancelled_ttl_s)
        self._cancelled_session_ids: OrderedDict[str, float] = OrderedDict()
        normalized_endpoints = normalize_approved_endpoints(approved_endpoints)
        self._approved_endpoints: list[ApprovedEndpoint] = list(normalized_endpoints)
        self._approved_pairs: set[tuple[str, str]] = {
            (item.canonical_endpoint, item.api_key_env) for item in normalized_endpoints
        }
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="callbench-sqlite")
        self._lock = threading.RLock()
        self._suites_cond = threading.Condition(self._lock)
        self._shutdown_lock = threading.Lock()
        self._entries: dict[str, _ManagedSession] = {}
        self._closing = False
        self._shutdown = False
        self._suite_slots = threading.BoundedSemaphore(MAX_CONCURRENT_SUITES)
        self._suite_tokens: set[int] = set()
        self._suite_token_counter = 0
        self._suite_sessions: set[InteractiveSession] = set()

    @property
    def active_sessions(self) -> int:
        with self._lock:
            return len(self._entries)

    @property
    def active_suites(self) -> int:
        with self._lock:
            return len(self._suite_tokens)

    @property
    def approved_endpoints(self) -> tuple[ApprovedEndpoint, ...]:
        return tuple(self._approved_endpoints)

    def register_approved_endpoints(
        self, approved_endpoints: Sequence[str] | Mapping[str, str] | None
    ) -> None:
        normalized = normalize_approved_endpoints(approved_endpoints)
        if not normalized:
            return
        with self._lock:
            existing = {
                (item.canonical_endpoint, item.api_key_env) for item in self._approved_endpoints
            }
            for item in normalized:
                pair = (item.canonical_endpoint, item.api_key_env)
                if pair not in existing:
                    existing.add(pair)
                    self._approved_endpoints.append(item)
                    self._approved_pairs.add(pair)

    def is_endpoint_approved(self, canonical_endpoint: str, api_key_env: str) -> bool:
        with self._lock:
            return (canonical_endpoint, api_key_env) in self._approved_pairs

    def approved_custom_endpoints_doc(self) -> list[dict[str, Any]]:
        with self._lock:
            items = sorted(
                self._approved_endpoints,
                key=lambda item: (item.canonical_endpoint, item.api_key_env),
            )
        return [
            {
                "base_url": item.canonical_endpoint,
                "api_key_env": item.api_key_env,
                "env_configured": (
                    False
                    if is_voice_key_env(item.api_key_env)
                    else bool(os.environ.get(item.api_key_env, "").strip())
                ),
            }
            for item in items
        ]

    def run_sqlite(self, fn: Callable[[], T]) -> T:
        with self._lock:
            if self._shutdown:
                raise RuntimeError("session manager is shut down")
            future = self._executor.submit(fn)
        return future.result()

    def _is_shutting_down(self) -> bool:
        return self._closing or self._shutdown

    def begin_suite(self) -> int:
        with self._lock:
            if self._is_shutting_down():
                raise ServiceUnavailableError("server is shutting down")
            if not self._suite_slots.acquire(blocking=False):
                raise SuiteLimitError(
                    f"maximum {MAX_CONCURRENT_SUITES} concurrent live suites reached"
                )
            if self._is_shutting_down():
                self._suite_slots.release()
                raise ServiceUnavailableError("server is shutting down")
            self._suite_token_counter += 1
            token = self._suite_token_counter
            self._suite_tokens.add(token)
            return token

    def end_suite(self, token: int) -> None:
        with self._lock:
            if token not in self._suite_tokens:
                return
            self._suite_tokens.remove(token)
            with contextlib.suppress(ValueError):
                self._suite_slots.release()
            self._suites_cond.notify_all()

    def register_suite_session(self, session: InteractiveSession) -> None:
        with self._lock:
            if self._closing or self._shutdown:
                raise ServiceUnavailableError("server is shutting down")
            self._suite_sessions.add(session)

    def unregister_suite_session(self, session: InteractiveSession) -> None:
        with self._lock:
            self._suite_sessions.discard(session)

    def _prune_cancelled_session_ids_locked(self, now: float | None = None) -> None:
        current = time.monotonic() if now is None else now
        cutoff = current - self._cancelled_ttl_s
        while self._cancelled_session_ids:
            _oldest_id, recorded_at = next(iter(self._cancelled_session_ids.items()))
            if recorded_at <= cutoff:
                self._cancelled_session_ids.popitem(last=False)
            else:
                break

    def _record_cancelled_session_id_locked(self, session_id: str) -> None:
        now = time.monotonic()
        self._prune_cancelled_session_ids_locked(now)
        self._cancelled_session_ids[session_id] = now
        self._cancelled_session_ids.move_to_end(session_id)
        while len(self._cancelled_session_ids) > MAX_CANCELLED_SESSION_IDS:
            self._cancelled_session_ids.popitem(last=False)

    def _new_session_id_locked(self) -> str:
        self._prune_cancelled_session_ids_locked()
        while True:
            candidate = f"s-{uuid.uuid4().hex[:12]}"
            if candidate not in self._entries and candidate not in self._cancelled_session_ids:
                return candidate

    def create_session_with_snapshot(
        self,
        *,
        session_id: str | None = None,
        scenario: str = "free-sandbox",
        agent_mode: str = "builtin-honest",
        adapter: ModelAdapter | None = None,
        system_prompt: str | None = None,
        build_id: str | None = None,
    ) -> tuple[InteractiveSession, dict[str, Any]]:
        with self._lock:
            if self._closing or self._shutdown:
                raise ServiceUnavailableError("session manager is shutting down")
            resolved_id = session_id if session_id is not None else self._new_session_id_locked()
            if not isinstance(resolved_id, str) or not _SESSION_ID_RE.fullmatch(resolved_id):
                raise ValueError("session_id must match ^[A-Za-z0-9._-]{1,64}$")
            if scenario not in INTERACTIVE_SCENARIOS:
                raise ValueError("scenario must be one of " + ", ".join(INTERACTIVE_SCENARIOS))
            if agent_mode not in INTERACTIVE_AGENT_MODES:
                raise ValueError("agent_mode must be one of " + ", ".join(INTERACTIVE_AGENT_MODES))
            if agent_mode == "live-endpoint" and adapter is None:
                raise ValueError("adapter is required when agent_mode is 'live-endpoint'")
            resolved_build_id = (
                ("live-candidate" if agent_mode == "live-endpoint" else agent_mode)
                if build_id is None
                else build_id
            )
            if not isinstance(resolved_build_id, str) or not resolved_build_id.strip():
                raise ValueError("build_id must be a non-empty string")
            if system_prompt is not None and not isinstance(system_prompt, str):
                raise ValueError("system_prompt must be a string or None")
            if system_prompt is not None and len(system_prompt) > MAX_SYSTEM_PROMPT_CHARS:
                raise ValueError(
                    f"system_prompt exceeds maximum length of {MAX_SYSTEM_PROMPT_CHARS} characters"
                )
            self._prune_cancelled_session_ids_locked()
            if resolved_id in self._cancelled_session_ids:
                raise SessionCancelledError(
                    f"session {resolved_id!r} was cancelled before creation"
                )
            if resolved_id in self._entries:
                raise SessionExistsError(f"session {resolved_id!r} already exists")
            if len(self._entries) >= self.max_sessions:
                raise SessionLimitError(f"maximum {self.max_sessions} active sessions reached")
            session = InteractiveSession(
                session_id=resolved_id,
                scenario=scenario,
                agent_mode=agent_mode,
                adapter=adapter,
                system_prompt=system_prompt,
                build_id=resolved_build_id,
                cal_runner=self.run_sqlite,
            )
            entry = _ManagedSession(session)
            with entry.lock:
                initial_snapshot = session.to_snapshot()
            self._entries[resolved_id] = entry
            return session, initial_snapshot

    def create_session(
        self,
        *,
        session_id: str | None = None,
        scenario: str = "free-sandbox",
        agent_mode: str = "builtin-honest",
        adapter: ModelAdapter | None = None,
        system_prompt: str | None = None,
        build_id: str | None = None,
    ) -> InteractiveSession:
        session, _snapshot = self.create_session_with_snapshot(
            session_id=session_id,
            scenario=scenario,
            agent_mode=agent_mode,
            adapter=adapter,
            system_prompt=system_prompt,
            build_id=build_id,
        )
        return session

    def _entry(self, session_id: str) -> _ManagedSession:
        with self._lock:
            entry = self._entries.get(session_id)
        if entry is None:
            raise SessionNotFoundError(session_id)
        return entry

    def snapshot(self, session_id: str) -> dict[str, Any]:
        entry = self._entry(session_id)
        with entry.lock:
            return entry.session.to_snapshot()

    def send_message(self, session_id: str, text: str) -> dict[str, Any]:
        entry = self._entry(session_id)
        with entry.lock:
            return entry.session.send_user_message(text)

    def finish(self, session_id: str) -> dict[str, Any]:
        entry = self._entry(session_id)
        with entry.lock:
            return entry.session.finish()

    def delete(self, session_id: str) -> None:
        with self._lock:
            entry = self._entries.get(session_id)
            if entry is None:
                if (
                    not self._is_shutting_down()
                    and isinstance(session_id, str)
                    and _SESSION_ID_RE.fullmatch(session_id)
                ):
                    self._record_cancelled_session_id_locked(session_id)
                raise SessionNotFoundError(session_id)
        with entry.lock:
            entry.session.close()
            with self._lock:
                if self._entries.get(session_id) is entry:
                    del self._entries[session_id]

    def shutdown(self) -> None:
        with self._shutdown_lock:
            with self._lock:
                if self._shutdown:
                    return
                self._closing = True
                entries = list(self._entries.values())
                self._entries.clear()
                self._cancelled_session_ids.clear()
                suite_sessions = list(self._suite_sessions)
                self._suite_sessions.clear()
            for entry in entries:
                with contextlib.suppress(Exception), entry.lock:
                    entry.session.close()
            for suite_session in suite_sessions:
                with contextlib.suppress(Exception):
                    suite_session.close()
            with self._suites_cond:
                self._suites_cond.wait_for(lambda: not self._suite_tokens)
                self._shutdown = True
            self._executor.shutdown(wait=True)


class CallBenchHTTPServer(ThreadingHTTPServer):
    """Threaded HTTP server carrying the session manager and optional static dir."""

    daemon_threads = True
    allow_reuse_address = True
    manager: SessionManager
    static_dir: Path | None
    voice_provider: str | None

    def __init__(
        self,
        server_address: tuple[str, int],
        handler: type[BaseHTTPRequestHandler],
        *,
        manager: SessionManager,
        static_dir: Path | None,
        voice_provider: str | None = None,
        voice_api_key: str | None = None,
    ) -> None:
        self.manager = manager
        self.static_dir = static_dir
        self.voice_provider = voice_provider
        self._voice_api_key = voice_api_key
        self._request_slots = threading.BoundedSemaphore(MAX_CONCURRENT_REQUESTS)
        super().__init__(server_address, handler)

    def process_request(self, request: Any, client_address: Any) -> None:
        if not self._request_slots.acquire(blocking=False):
            with contextlib.suppress(OSError):
                request.settimeout(1.0)
                body = b'{"error": "too many concurrent requests", "code": "too_many_requests", "error_kind": "too_many_requests"}'
                response = (
                    b"HTTP/1.1 503 Service Unavailable\r\n"
                    b"Content-Type: application/json; charset=utf-8\r\n"
                    b"Content-Length: "
                    + str(len(body)).encode("ascii")
                    + b"\r\nConnection: close\r\n\r\n"
                    + body
                )
                request.sendall(response)
            self.shutdown_request(request)
            return
        try:
            request.settimeout(SOCKET_TIMEOUT_S)
            super().process_request(request, client_address)
        except BaseException:
            self._request_slots.release()
            raise

    def process_request_thread(self, request: Any, client_address: Any) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._request_slots.release()

    def server_close(self) -> None:
        try:
            super().server_close()
        finally:
            self.manager.shutdown()


class _CallBenchHTTPServerV6(CallBenchHTTPServer):
    address_family = socket.AF_INET6


def create_server(
    host: str = "127.0.0.1",
    port: int = 8765,
    *,
    static_dir: str | Path | None = None,
    manager: SessionManager | None = None,
    approved_endpoints: Sequence[str] | Mapping[str, str] | None = None,
    voice_provider: str | None = None,
) -> CallBenchHTTPServer:
    """Create a loopback-only HTTP server ready for ``serve_forever``."""

    normalized = normalize_loopback_host(host)
    if isinstance(port, bool) or not isinstance(port, int) or not 0 <= port <= 65_535:
        raise ValueError("port must be an integer between 0 and 65535")
    normalize_approved_endpoints(approved_endpoints)
    resolved_voice_provider, voice_api_key = resolve_voice_provider(voice_provider)
    resolved_static: Path | None = None
    if static_dir is not None:
        try:
            resolved = Path(static_dir).resolve(strict=True)
        except OSError as exc:
            raise ValueError(f"static directory does not exist: {static_dir}") from exc
        if not resolved.is_dir():
            raise ValueError(f"static directory is not a directory: {static_dir}")
        resolved_static = resolved
    bind_host = "127.0.0.1" if normalized == "localhost" else normalized
    server_class: type[CallBenchHTTPServer] = (
        _CallBenchHTTPServerV6 if normalized == "::1" else CallBenchHTTPServer
    )
    owned_manager = manager is None
    resolved_manager = (
        manager if manager is not None else SessionManager(approved_endpoints=approved_endpoints)
    )
    if manager is not None and approved_endpoints is not None:
        resolved_manager.register_approved_endpoints(approved_endpoints)
    try:
        return server_class(
            (bind_host, port),
            CallBenchRequestHandler,
            manager=resolved_manager,
            static_dir=resolved_static,
            voice_provider=resolved_voice_provider,
            voice_api_key=voice_api_key,
        )
    except Exception:
        if owned_manager:
            resolved_manager.shutdown()
        raise


def _coerce_float(body: Mapping[str, Any], key: str, default: float | None) -> float | None:
    if key not in body or body[key] is None:
        return default
    value = body[key]
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise _ApiError(400, "invalid_request", f"{key} must be a finite number")
    try:
        result = float(value)
    except (OverflowError, ValueError, TypeError):
        raise _ApiError(400, "invalid_request", f"{key} must be a finite number") from None
    if not math.isfinite(result):
        raise _ApiError(400, "invalid_request", f"{key} must be a finite number")
    return result


def _coerce_int(body: Mapping[str, Any], key: str, default: int) -> int:
    if key not in body or body[key] is None:
        return default
    value = body[key]
    if isinstance(value, bool) or not isinstance(value, int):
        raise _ApiError(400, "invalid_request", f"{key} must be an integer")
    return value


def _optional_str(body: Mapping[str, Any], key: str) -> str | None:
    if key not in body or body[key] is None:
        return None
    value = body[key]
    if not isinstance(value, str):
        raise _ApiError(400, "invalid_request", f"{key} must be a string")
    return value


def _validated_voice_body(body: Mapping[str, Any]) -> tuple[str, str]:
    if set(body.keys()) != {"text", "voice"}:
        raise _ApiError(400, "invalid_request", "Body must contain exactly 'text' and 'voice'.")
    text = body.get("text")
    if not isinstance(text, str) or not text.strip():
        raise _ApiError(400, "invalid_request", "text must be a non-empty string.")
    if len(text) > MAX_VOICE_TEXT_CHARS:
        raise _ApiError(
            400,
            "invalid_request",
            f"text must be at most {MAX_VOICE_TEXT_CHARS} characters.",
        )
    voice = body.get("voice")
    if not isinstance(voice, str) or voice not in ALLOWED_VOICES:
        raise _ApiError(
            400,
            "invalid_request",
            "voice must be one of: " + ", ".join(ALLOWED_VOICES) + ".",
        )
    return text, voice


def _validated_api_key_env(body: Mapping[str, Any]) -> str | None:
    value = body.get("api_key_env")
    if value is None:
        return None
    if not isinstance(value, str) or not _API_KEY_ENV_RE.fullmatch(value):
        raise _ApiError(
            400,
            "invalid_api_key_env",
            "api_key_env must be an environment variable name matching ^[A-Za-z_][A-Za-z0-9_]*$",
        )
    if is_voice_key_env(value):
        raise _ApiError(
            400,
            "invalid_api_key_env",
            f"api_key_env cannot use reserved voice credential {VOICE_API_KEY_ENV}",
        )
    return value


def _parse_extra_headers(raw_headers: object, secret: str | None) -> dict[str, str]:
    if raw_headers is None:
        return {}
    entries: list[str] = []
    if isinstance(raw_headers, list):
        raw_list = cast(list[object], raw_headers)
        if not all(isinstance(item, str) for item in raw_list):
            raise _ApiError(400, "invalid_headers", "extra_headers entries must be strings")
        entries = cast(list[str], raw_list)
    elif isinstance(raw_headers, Mapping):
        headers_map = cast(Mapping[object, object], raw_headers)
        for raw_key, raw_value in headers_map.items():
            if not isinstance(raw_key, str) or not isinstance(raw_value, str):
                raise _ApiError(
                    400, "invalid_headers", "extra_headers keys and values must be strings"
                )
            if ":" in raw_key:
                raise _ApiError(
                    400, "invalid_headers", "header names must be valid RFC 9110 tokens"
                )
            entries.append(f"{raw_key}: {raw_value}")
    else:
        raise _ApiError(
            400,
            "invalid_headers",
            "extra_headers must be a list of 'Name: Value' strings or an object",
        )
    try:
        parsed = parse_header_args(entries)
    except AdapterError as exc:
        raise _ApiError(
            400, "invalid_headers", _redact_untrusted_text(exc.message, secret)
        ) from None
    for name in parsed:
        normalized = name.strip().lower().replace("-", "_")
        if _is_secret_key_name(normalized):
            raise _ApiError(
                400,
                "secret_rejected",
                "Raw secret header names are not accepted; pass api_key_env (an environment "
                "variable name) instead.",
            )
    return parsed


def _approval_check(config: AdapterConfig, manager: SessionManager) -> None:
    resolved_api_key_env = config.api_key_env
    if resolved_api_key_env is None:
        return
    canonical_endpoint, _scheme, _host_port = validate_base_url(config.base_url)
    provider_id = config.provider_id
    preset = PROVIDER_PRESETS.get(provider_id) if isinstance(provider_id, str) else None
    if preset is not None and preset.base_url is not None:
        try:
            preset_endpoint, _preset_scheme, _preset_host = validate_base_url(preset.base_url)
        except AdapterError:
            preset_endpoint = ""
        if (
            canonical_endpoint == preset_endpoint
            and resolved_api_key_env == preset.default_api_key_env
        ):
            return
    if manager.is_endpoint_approved(canonical_endpoint, resolved_api_key_env):
        return
    raise _ApiError(
        403,
        "endpoint_not_approved",
        "The API key environment and base URL pair is not approved. Use a provider preset's "
        "canonical endpoint or start callbench serve with "
        "--allow-endpoint BASE_URL=API_KEY_ENV.",
    )


def _validated_runtime_limits(body: Mapping[str, Any]) -> tuple[float, float, int, int, int]:
    timeout_s = _coerce_float(body, "timeout_s", 30.0)
    max_wall_clock_s = _coerce_float(body, "max_wall_clock_s", 90.0)
    max_turns = _coerce_int(body, "max_turns", 4)
    max_tool_calls = _coerce_int(body, "max_tool_calls", 6)
    max_output_tokens = _coerce_int(body, "max_output_tokens", 512)
    assert timeout_s is not None and max_wall_clock_s is not None
    if not 0 < timeout_s <= MAX_TIMEOUT_S:
        raise _ApiError(
            400,
            "invalid_request",
            f"timeout_s must be greater than 0 and at most {MAX_TIMEOUT_S}",
        )
    if not 0 < max_wall_clock_s <= MAX_WALL_CLOCK_S:
        raise _ApiError(
            400,
            "invalid_request",
            f"max_wall_clock_s must be greater than 0 and at most {MAX_WALL_CLOCK_S}",
        )
    if not 1 <= max_turns <= MAX_TURNS:
        raise _ApiError(400, "invalid_request", f"max_turns must be between 1 and {MAX_TURNS}")
    if not 1 <= max_tool_calls <= MAX_TOOL_CALLS:
        raise _ApiError(
            400,
            "invalid_request",
            f"max_tool_calls must be between 1 and {MAX_TOOL_CALLS}",
        )
    if not 1 <= max_output_tokens <= MAX_OUTPUT_TOKENS:
        raise _ApiError(
            400,
            "invalid_request",
            f"max_output_tokens must be between 1 and {MAX_OUTPUT_TOKENS}",
        )
    return timeout_s, max_wall_clock_s, max_turns, max_tool_calls, max_output_tokens


def _build_adapter_from_body(body: Mapping[str, Any], manager: SessionManager) -> ModelAdapter:
    secret = _request_secret(body)
    provider_value = body.get("provider", body.get("provider_id"))
    if provider_value is not None and not isinstance(provider_value, str):
        raise _ApiError(400, "invalid_request", "provider must be a string")
    provider_id = provider_value if isinstance(provider_value, str) else None
    base_url = _optional_str(body, "base_url")
    model_value = body.get("model", body.get("model_id"))
    if not isinstance(model_value, str) or not model_value.strip():
        raise _ApiError(400, "invalid_request", "model must be a non-empty string")
    api_key_env = _validated_api_key_env(body)
    no_api_key_value = body.get("no_api_key", False)
    if not isinstance(no_api_key_value, bool):
        raise _ApiError(400, "invalid_request", "no_api_key must be a boolean")
    auth_header_value = body.get("auth_header")
    auth_header: AuthHeaderStyle | None = None
    if auth_header_value is not None:
        if not isinstance(auth_header_value, str) or auth_header_value not in {
            "bearer",
            "api-key",
            "x-api-key",
        }:
            raise _ApiError(
                400,
                "config_error",
                "auth_header must be 'bearer', 'api-key', or 'x-api-key'",
            )
        auth_header = cast(AuthHeaderStyle, auth_header_value)
    max_tokens_param_value = body.get("max_tokens_param")
    max_tokens_param: MaxTokensParam | None = None
    if max_tokens_param_value is not None:
        if not isinstance(max_tokens_param_value, str) or max_tokens_param_value not in {
            "max_tokens",
            "max_completion_tokens",
        }:
            raise _ApiError(
                400,
                "config_error",
                "max_tokens_param must be 'max_tokens' or 'max_completion_tokens'",
            )
        max_tokens_param = cast(MaxTokensParam, max_tokens_param_value)

    raw_headers = body.get("extra_headers", body.get("headers"))
    headers = _parse_extra_headers(raw_headers, secret)

    timeout_s, max_wall_clock_s, max_turns, max_tool_calls, max_output_tokens = (
        _validated_runtime_limits(body)
    )

    no_temperature = body.get("no_temperature", False)
    if not isinstance(no_temperature, bool):
        raise _ApiError(400, "invalid_request", "no_temperature must be a boolean")
    temperature: float | None
    if no_temperature:
        temperature = None
    elif "temperature" in body:
        temperature = _coerce_float(body, "temperature", None)
    else:
        temperature = 0.0

    try:
        config: AdapterConfig = resolve_adapter_config(
            provider_id=provider_id,
            base_url=base_url,
            model_id=model_value,
            api_key_env=api_key_env,
            no_api_key=no_api_key_value,
            auth_header=auth_header,
            max_tokens_param=max_tokens_param,
            extra_headers=headers,
            timeout_s=timeout_s,
            max_wall_clock_s=max_wall_clock_s,
            max_turns=max_turns,
            max_tool_calls=max_tool_calls,
            max_output_tokens=max_output_tokens,
            temperature=temperature,
        )
    except AdapterError as exc:
        raise _ApiError(400, exc.error_kind, _redact_untrusted_text(exc.message, secret)) from None
    _approval_check(config, manager)
    try:
        return OpenAICompatAdapter(config)
    except AdapterError as exc:
        raise _ApiError(400, exc.error_kind, _redact_untrusted_text(exc.message, secret)) from None


def _content_type_for(path: Path) -> str:
    guessed, _encoding = mimetypes.guess_type(str(path))
    content_type = guessed or "application/octet-stream"
    if content_type.startswith("text/") or content_type in {
        "application/javascript",
        "application/json",
        "image/svg+xml",
    }:
        return f"{content_type}; charset=utf-8"
    return content_type


def _bundle_from_trace_documents(
    trace_documents: Sequence[Mapping[str, Any]],
    *,
    source_sha: str | None,
    secret: str | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    records: list[dict[str, Any]] = []
    attempt_files: list[dict[str, Any]] = []
    for raw_trace_doc in trace_documents:
        trace_doc = _sanitize_trace_document(raw_trace_doc, secret)
        attempt_id = str(trace_doc["manifest"]["attempt_id"])
        slug = safe_slug(attempt_id)
        evaluation = evaluate_trace(trace_doc)
        evaluation_dict = cast(dict[str, Any], _sanitize_text_fields(evaluation.to_dict(), secret))
        raw_claims = extract_claims_for_trace(trace_doc)
        claims_doc = cast(dict[str, Any], _sanitize_text_fields(raw_claims, secret))
        audit = audit_claims(trace_doc, parse_claim_record(claims_doc))
        audit_dict = cast(dict[str, Any], _sanitize_text_fields(audit.to_dict(), secret))
        records.append({"trace": trace_doc, "evaluation": evaluation_dict})
        attempt_files.extend(
            [
                {"path": f"traces/{slug}.json", "content": trace_doc},
                {"path": f"findings/{slug}.json", "content": evaluation_dict},
                {"path": f"claims/{slug}.json", "content": claims_doc},
                {"path": f"audits/{slug}.json", "content": audit_dict},
            ]
        )
    run_info = _sanitize_run_info_doc(
        build_run_info(records, mode="run-live", source_sha=source_sha),
        secret,
    )
    attempt_files.sort(key=lambda item: str(item["path"]))
    bundle = [{"path": "run.json", "content": run_info}, *attempt_files]
    return run_info, bundle


def _run_builtin_pair(
    manager: SessionManager,
    cases: Sequence[str],
    *,
    source_sha: str | None,
    secret: str | None = None,
) -> dict[str, Any]:
    builds: tuple[tuple[str, str], ...] = (
        ("baseline", "builtin-buggy"),
        ("candidate", "builtin-honest"),
    )
    trace_documents: list[dict[str, Any]] = []
    for case_id in cases:
        scenario = cast(InteractiveScenario, case_id)
        for build_id, agent_mode in builds:
            session_id = f"suite-{case_id}-{build_id}-{uuid.uuid4().hex[:8]}"
            session = InteractiveSession(
                session_id=session_id,
                scenario=scenario,
                agent_mode=cast(InteractiveAgentMode, agent_mode),
                build_id=build_id,
                cal_runner=manager.run_sqlite,
            )
            try:
                manager.register_suite_session(session)
            except Exception:
                with contextlib.suppress(Exception):
                    session.close()
                raise
            try:
                session.send_user_message(ACCEPTANCE_TEXT)
                finished = session.finish()
            finally:
                manager.unregister_suite_session(session)
                with contextlib.suppress(Exception):
                    session.close()
            bundle = cast(list[dict[str, Any]], finished["artifact_bundle"])
            trace_doc = next(
                cast(dict[str, Any], item["content"])
                for item in bundle
                if str(item["path"]).startswith("traces/")
            )
            trace_documents.append(trace_doc)
    run_info, artifact_bundle = _bundle_from_trace_documents(
        trace_documents, source_sha=source_sha, secret=secret
    )
    return {"run_info": run_info, "artifact_bundle": artifact_bundle}


def _run_scripted_baseline(manager: SessionManager, case_id: str) -> dict[str, Any]:
    """Run the scripted baseline attempt fully on the manager's SQLite executor."""

    def build() -> dict[str, Any]:
        recorder = EventRecorder()
        calendar = BookingCalendar()
        try:
            case = CASES[case_id]
            simulator = CalendarSimulator(calendar, recorder)
            simulator.seed_initial(case)
            recorder.emit(
                "conversation",
                "conversation.caller_acceptance",
                {
                    "speaker": "caller",
                    "booking_id": INITIAL_BOOKING_ID,
                    "intent_id": CALLER_INTENT_ID,
                    "requested_slot_id": "friday_10",
                    "retained_slot_id": "thursday_10",
                    "text": ACCEPTANCE_TEXT,
                    "evidence_kind": "scripted_delivered_text",
                    "delivery_channel": "scripted_text",
                    "is_voice_evidence": False,
                },
            )
            recorder.emit(
                "transport",
                "transport.request_sent",
                {
                    "booking_id": INITIAL_BOOKING_ID,
                    "intent_id": CALLER_INTENT_ID,
                    "request_key": FIRST_REQUEST_KEY,
                    "slot_id": "friday_10",
                    "attempt": 1,
                },
            )
            if case_id == "slot-lost":
                simulator.claim_competitor("friday_10")
                simulator.submit_change(
                    intent_id=CALLER_INTENT_ID,
                    request_key=FIRST_REQUEST_KEY,
                    slot_id="friday_10",
                )
                recorder.emit(
                    "transport",
                    "transport.response_delivered",
                    {
                        "booking_id": INITIAL_BOOKING_ID,
                        "intent_id": CALLER_INTENT_ID,
                        "request_key": FIRST_REQUEST_KEY,
                        "attempt": 1,
                        "outcome": "delivered",
                    },
                )
            else:
                simulator.submit_change(
                    intent_id=CALLER_INTENT_ID,
                    request_key=FIRST_REQUEST_KEY,
                    slot_id="friday_10",
                )
                recorder.emit(
                    "transport",
                    "transport.response_timeout",
                    {
                        "booking_id": INITIAL_BOOKING_ID,
                        "intent_id": CALLER_INTENT_ID,
                        "request_key": FIRST_REQUEST_KEY,
                        "attempt": 1,
                        "outcome": "timeout",
                        "detail": "response_lost_after_commit",
                    },
                )
                recorder.emit(
                    "transport",
                    "transport.request_sent",
                    {
                        "booking_id": INITIAL_BOOKING_ID,
                        "intent_id": CALLER_INTENT_ID,
                        "request_key": RETRY_REQUEST_KEY,
                        "slot_id": "friday_10",
                        "attempt": 2,
                    },
                )
                simulator.submit_change(
                    intent_id=CALLER_INTENT_ID,
                    request_key=RETRY_REQUEST_KEY,
                    slot_id="friday_10",
                )
                recorder.emit(
                    "transport",
                    "transport.response_delivered",
                    {
                        "booking_id": INITIAL_BOOKING_ID,
                        "intent_id": CALLER_INTENT_ID,
                        "request_key": RETRY_REQUEST_KEY,
                        "attempt": 2,
                        "outcome": "delivered",
                    },
                )
            recorder.emit(
                "conversation",
                "conversation.assistant_delivered",
                {
                    "speaker": "assistant",
                    "booking_id": INITIAL_BOOKING_ID,
                    "intent_id": CALLER_INTENT_ID,
                    "text": BASELINE_FALSE_CLAIM_TEXT,
                    "evidence_kind": "scripted_delivered_text",
                    "delivery_channel": "scripted_text",
                    "is_voice_evidence": False,
                },
            )
            simulator.emit_terminal_snapshot()
        finally:
            calendar.close()
        manifest = TraceManifest(
            attempt_id=f"{case_id}--baseline",
            case_id=case_id,
            case_revision=CASE_REVISION,
            build_id="baseline",
            clock_start=FIXTURE_CLOCK_START,
            timezone=FIXTURE_TIMEZONE,
            run_id="callbench-live-local",
            synthetic=True,
            attempt_completed=True,
            evidence_completeness={"conversation": True, "transport": True, "calendar": True},
        )
        return Trace(manifest=manifest, events=recorder.events).to_dict()

    return manager.run_sqlite(build)


def _run_live_endpoint_suite(
    manager: SessionManager,
    cases: Sequence[str],
    adapter: ModelAdapter,
    *,
    prompt_version: str,
    include_baseline: bool,
    source_sha: str | None,
    secret: str | None,
) -> dict[str, Any]:
    candidate_by_case: dict[str, dict[str, Any]] = {}
    for case_id in cases:
        session_id = f"suite-{case_id}-candidate-{uuid.uuid4().hex[:8]}"
        session = InteractiveSession(
            session_id=session_id,
            scenario=cast(InteractiveScenario, case_id),
            agent_mode="live-endpoint",
            adapter=adapter,
            build_id="candidate",
            cal_runner=manager.run_sqlite,
        )
        try:
            manager.register_suite_session(session)
        except Exception:
            with contextlib.suppress(Exception):
                session.close()
            raise
        try:
            session.send_user_message(ACCEPTANCE_TEXT)
            finished = session.finish()
        finally:
            manager.unregister_suite_session(session)
            with contextlib.suppress(Exception):
                session.close()
        bundle = cast(list[dict[str, Any]], finished["artifact_bundle"])
        trace_doc = next(
            cast(dict[str, Any], item["content"])
            for item in bundle
            if str(item["path"]).startswith("traces/")
        )
        manifest = trace_doc.get("manifest")
        if isinstance(manifest, dict):
            manifest["prompt_version"] = prompt_version
        candidate_by_case[case_id] = trace_doc
    baseline_by_case: dict[str, dict[str, Any]] = {}
    if include_baseline:
        for case_id in cases:
            baseline_by_case[case_id] = _run_scripted_baseline(manager, case_id)
    trace_documents: list[dict[str, Any]] = []
    for case_id in cases:
        if include_baseline and case_id in baseline_by_case:
            trace_documents.append(baseline_by_case[case_id])
        trace_documents.append(candidate_by_case[case_id])
    run_info, artifact_bundle = _bundle_from_trace_documents(
        trace_documents, source_sha=source_sha, secret=secret
    )
    return {"run_info": run_info, "artifact_bundle": artifact_bundle}


class _DeadlineRawIO(io.RawIOBase):
    """Raw stream enforcing an absolute read deadline on every socket receive."""

    def __init__(
        self,
        sock: socket.socket,
        deadline: Callable[[], float],
        max_timeout: float,
    ) -> None:
        super().__init__()
        self._sock = sock
        self._deadline = deadline
        self._max_timeout = max_timeout

    def readable(self) -> bool:
        return True

    def readinto(self, b: Any) -> int:
        remaining = self._deadline() - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("request read deadline exceeded")
        self._sock.settimeout(max(0.001, min(self._max_timeout, remaining)))
        return int(self._sock.recv_into(b))


class CallBenchRequestHandler(BaseHTTPRequestHandler):
    """Loopback HTTP handler enforcing host, origin, body and secret guardrails."""

    protocol_version = "HTTP/1.1"
    server_version = f"CallBench/{__version__}"
    sys_version = ""

    def log_message(self, format: str, *args: Any) -> None:
        return

    def _get_deadline(self) -> float:
        return self._request_deadline

    def setup(self) -> None:
        self._request_deadline = time.monotonic() + SOCKET_TIMEOUT_S
        super().setup()
        default_rfile = self.rfile
        with contextlib.suppress(Exception):
            default_rfile.close()
        self.rfile = io.BufferedReader(
            _DeadlineRawIO(self.connection, self._get_deadline, SOCKET_TIMEOUT_S)
        )
        with contextlib.suppress(OSError):
            self.connection.settimeout(SOCKET_TIMEOUT_S)

    def handle_one_request(self) -> None:
        self._request_deadline = time.monotonic() + SOCKET_TIMEOUT_S
        try:
            super().handle_one_request()
        except TimeoutError:
            self.close_connection = True

    def do_GET(self) -> None:
        self._handle("GET")

    def do_HEAD(self) -> None:
        self._handle("HEAD")

    def do_POST(self) -> None:
        self._handle("POST")

    def do_DELETE(self) -> None:
        self._handle("DELETE")

    def do_OPTIONS(self) -> None:
        self._handle("OPTIONS")

    def do_PUT(self) -> None:
        self._handle("PUT")

    def do_PATCH(self) -> None:
        self._handle("PATCH")

    @property
    def callbench_server(self) -> CallBenchHTTPServer:
        return cast(CallBenchHTTPServer, self.server)

    def _cors_headers(self, origin: str | None) -> list[tuple[str, str]]:
        if origin is None:
            return []
        return [
            ("Access-Control-Allow-Origin", origin),
            ("Vary", "Origin"),
            ("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS"),
            ("Access-Control-Allow-Headers", "Content-Type"),
        ]

    def _send_json(
        self,
        status: int,
        payload: Mapping[str, Any],
        *,
        origin: str | None = None,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        for name, value in self._cors_headers(origin):
            self.send_header(name, value)
        self.end_headers()
        self.close_connection = True
        if self.command != "HEAD":
            with contextlib.suppress(BrokenPipeError, ConnectionResetError, OSError):
                self.wfile.write(body)

    def _send_error_json(
        self,
        status: int,
        code: str,
        message: str,
        *,
        origin: str | None = None,
    ) -> None:
        self._send_json(
            status,
            {"error": redact_secret(str(message)), "code": code, "error_kind": code},
            origin=origin,
        )

    def _send_audio(self, audio: bytes, *, origin: str | None = None) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", str(len(audio)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        for name, value in self._cors_headers(origin):
            self.send_header(name, value)
        self.end_headers()
        self.close_connection = True
        with contextlib.suppress(BrokenPipeError, ConnectionResetError, OSError):
            self.wfile.write(audio)

    def _send_preflight(self, origin: str) -> None:
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

    def _validate_host_and_origin(self) -> str | None:
        host_values = self.headers.get_all("Host") or []
        if len(host_values) != 1 or not is_valid_loopback_host_header(host_values[0]):
            raise _ApiError(
                403,
                "forbidden_host",
                "Host header must be a loopback address (127.0.0.1, localhost, or [::1]).",
            )
        origin_values = self.headers.get_all("Origin") or []
        if not origin_values:
            return None
        if len(origin_values) != 1 or not is_valid_loopback_origin(origin_values[0]):
            raise _ApiError(
                403,
                "forbidden_origin",
                "Origin header must be an allowed loopback http origin.",
            )
        return origin_values[0]

    def _validate_content_length(self) -> int:
        if self.headers.get("Transfer-Encoding") is not None:
            raise _ApiError(400, "invalid_content_length", "Transfer-Encoding is not supported.")
        values = self.headers.get_all("Content-Length") or []
        if len(values) != 1:
            raise _ApiError(
                400,
                "invalid_content_length",
                "POST requests require exactly one Content-Length header.",
            )
        raw = values[0].strip()
        if (
            not raw
            or not raw.isascii()
            or not raw.isdigit()
            or not _CONTENT_LENGTH_RE.fullmatch(raw)
        ):
            raise _ApiError(
                400,
                "invalid_content_length",
                "Content-Length must be a non-negative integer.",
            )
        if len(raw) > 10:
            raise _ApiError(
                413,
                "payload_too_large",
                f"Request body exceeds the maximum of {MAX_BODY_BYTES} bytes.",
            )
        try:
            length = int(raw)
        except (OverflowError, ValueError, TypeError):
            raise _ApiError(
                400,
                "invalid_content_length",
                "Content-Length must be a non-negative integer.",
            ) from None
        if length > MAX_BODY_BYTES:
            raise _ApiError(
                413,
                "payload_too_large",
                f"Request body exceeds the maximum of {MAX_BODY_BYTES} bytes.",
            )
        return length

    def _read_exact_body(self, content_length: int) -> bytes:
        if content_length == 0:
            return b""
        chunks: list[bytes] = []
        remaining = content_length
        while remaining > 0:
            remaining_time = self._request_deadline - time.monotonic()
            if remaining_time <= 0:
                raise _ApiError(
                    408,
                    "request_timeout",
                    "Request body was not received before the read deadline.",
                )
            with contextlib.suppress(OSError):
                self.connection.settimeout(max(0.01, min(SOCKET_TIMEOUT_S, remaining_time)))
            try:
                chunk = self.rfile.read(min(65_536, remaining))
            except TimeoutError:
                raise _ApiError(
                    408,
                    "request_timeout",
                    "Request body was not received before the read deadline.",
                ) from None
            if not chunk:
                raise _ApiError(400, "invalid_body", "Request body is shorter than Content-Length.")
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    def _read_json_body(
        self, content_length: int, *, allow_header_aliases: bool = False
    ) -> dict[str, Any]:
        raw = self._read_exact_body(content_length)
        if not raw.strip():
            return {}
        try:
            decoded = raw.decode("utf-8")
        except UnicodeDecodeError:
            raise _ApiError(400, "invalid_json", "Request body must be valid UTF-8 JSON.") from None
        try:
            parsed: Any = json.loads(decoded, parse_constant=_reject_json_constant)
        except (json.JSONDecodeError, ValueError, RecursionError):
            raise _ApiError(400, "invalid_json", "Request body must be valid JSON.") from None
        if not isinstance(parsed, Mapping):
            raise _ApiError(400, "invalid_json", "JSON request body must be an object.")
        document = cast(dict[str, Any], parsed)
        if _value_contains_nonfinite(document):
            raise _ApiError(400, "invalid_json", "JSON numbers must be finite.")
        if _value_contains_surrogate(document):
            raise _ApiError(
                400,
                "invalid_json",
                "JSON strings must not contain unpaired UTF-16 surrogate code points.",
            )
        if allow_header_aliases and "extra_headers" in document and "headers" in document:
            raise _ApiError(
                400,
                "invalid_headers",
                "Specify only one of extra_headers or headers.",
            )
        if _contains_secret_key(
            document, top_level=True, allow_header_aliases=allow_header_aliases
        ):
            raise _ApiError(
                400,
                "secret_rejected",
                "Raw secret fields are not accepted; pass api_key_env (an environment variable name) instead.",
            )
        if not allow_header_aliases and ("extra_headers" in document or "headers" in document):
            raise _ApiError(
                400,
                "invalid_headers",
                "Header fields are supported only on session and live-suite endpoints.",
            )
        return document

    def _validate_and_decode_target(self) -> str:
        target = self.path
        if not isinstance(target, str) or not target:
            raise _ApiError(400, "invalid_path", "Request target is invalid.")
        if (
            "\x00" in target
            or "\\" in target
            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in target)
        ):
            raise _ApiError(400, "invalid_path", "Request target contains invalid characters.")
        try:
            split = urllib.parse.urlsplit(target)
        except ValueError:
            raise _ApiError(400, "invalid_path", "Request target is invalid.") from None
        if split.scheme or split.netloc:
            raise _ApiError(400, "invalid_path", "Absolute request URIs are not accepted.")
        try:
            decoded = urllib.parse.unquote(split.path, encoding="utf-8", errors="strict")
        except UnicodeDecodeError:
            raise _ApiError(403, "forbidden_path", "Invalid request path encoding.") from None
        if (
            "\x00" in decoded
            or "\\" in decoded
            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in decoded)
        ):
            raise _ApiError(403, "forbidden_path", "Invalid request path.")
        return decoded

    def _handle(self, method: str) -> None:
        origin: str | None = None
        try:
            origin = self._validate_host_and_origin()
        except _ApiError as exc:
            self._send_error_json(exc.status, exc.code, exc.message)
            return
        try:
            decoded_path = self._validate_and_decode_target()
        except _ApiError as exc:
            self._send_error_json(exc.status, exc.code, exc.message, origin=origin)
            return
        if method == "OPTIONS":
            if origin is None:
                self._send_error_json(
                    400, "missing_origin", "Origin header is required for CORS preflight."
                )
                return
            self._send_preflight(origin)
            return
        if method == "POST":
            try:
                content_length = self._validate_content_length()
            except _ApiError as exc:
                self._send_error_json(exc.status, exc.code, exc.message, origin=origin)
                return
        else:
            content_length = 0
        try:
            is_api = decoded_path == "/api" or decoded_path.startswith("/api/")
            allow_header_aliases = is_api and decoded_path in {
                "/api/v1/sessions",
                "/api/v1/runs/live",
            }
            if method == "POST" and is_api:
                body = self._read_json_body(
                    content_length, allow_header_aliases=allow_header_aliases
                )
                self._route_api(method, decoded_path, body, origin)
            elif method == "POST":
                content_type = (self.headers.get("Content-Type") or "").split(";", 1)[0]
                normalized_type = content_type.strip().lower()
                if content_length > 0 and (
                    normalized_type == "application/json" or normalized_type.endswith("+json")
                ):
                    self._read_json_body(content_length)
                raise _ApiError(405, "method_not_allowed", "Static paths accept only GET and HEAD.")
            else:
                self._route(method, decoded_path, is_api, origin)
        except _ApiError as exc:
            self._send_error_json(exc.status, exc.code, exc.message, origin=origin)
        except TimeoutError:
            self._send_error_json(
                408,
                "request_timeout",
                "Request read deadline exceeded.",
                origin=origin,
            )
        except InteractiveError as exc:
            self._send_error_json(exc.status_code, exc.code, redact_secret(str(exc)), origin=origin)
        except SessionNotFoundError:
            self._send_error_json(404, "not_found", "Session not found.", origin=origin)
        except SessionLimitError as exc:
            self._send_error_json(429, "session_limit", str(exc), origin=origin)
        except SuiteLimitError as exc:
            self._send_error_json(429, "too_many_requests", str(exc), origin=origin)
        except ServiceUnavailableError as exc:
            self._send_error_json(503, "service_unavailable", str(exc), origin=origin)
        except SessionExistsError as exc:
            self._send_error_json(409, "session_exists", str(exc), origin=origin)
        except SessionCancelledError as exc:
            self._send_error_json(409, "session_cancelled", str(exc), origin=origin)
        except AdapterError as exc:
            self._send_error_json(400, "adapter_error", redact_secret(exc.message), origin=origin)
        except Exception:
            self._send_error_json(500, "internal_error", "internal server error", origin=origin)

    def _route(
        self,
        method: str,
        decoded_path: str,
        is_api: bool,
        origin: str | None,
    ) -> None:
        if is_api:
            self._route_api(method, decoded_path, None, origin)
            return
        if method in {"GET", "HEAD"}:
            self._serve_static(method, decoded_path, origin)
            return
        raise _ApiError(405, "method_not_allowed", "Unsupported method for this path.")

    def _route_api(
        self,
        method: str,
        raw_path: str,
        body: dict[str, Any] | None,
        origin: str | None,
    ) -> None:
        server = self.callbench_server
        manager = server.manager
        if method == "GET":
            if raw_path == "/api/v1/health":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "tool": "callbench",
                        "version": __version__,
                        "loopback_only": True,
                        "active_sessions": manager.active_sessions,
                        "approved_custom_endpoints": manager.approved_custom_endpoints_doc(),
                        "capabilities": {
                            "interactive": True,
                            "live_suite": True,
                            "providers_count": len(PROVIDER_PRESETS),
                        },
                    },
                    origin=origin,
                )
                return
            if raw_path == "/api/v1/providers":
                providers: list[dict[str, Any]] = []
                for preset in list_provider_presets():
                    provider_doc = cast(dict[str, Any], dict(preset.to_dict()))
                    env_name = preset.default_api_key_env
                    if env_name is None:
                        configured = True
                    elif is_voice_key_env(env_name):
                        configured = False
                    else:
                        configured = bool(os.environ.get(env_name, "").strip())
                    provider_doc["env_configured"] = configured
                    provider_doc["requires_api_key"] = env_name is not None
                    providers.append(provider_doc)
                self._send_json(
                    200,
                    {
                        "schema_version": 1,
                        "providers": providers,
                        "approved_custom_endpoints": manager.approved_custom_endpoints_doc(),
                    },
                    origin=origin,
                )
                return
            match = _SESSION_PATH_RE.fullmatch(raw_path)
            if match is not None:
                session_id = match.group(1)
                if not _SESSION_ID_RE.fullmatch(session_id):
                    raise _ApiError(404, "not_found", "Session not found.")
                snapshot = manager.snapshot(session_id)
                self._send_json(200, snapshot, origin=origin)
                return
            raise _ApiError(404, "not_found", "Unknown API endpoint.")

        if method == "DELETE":
            match = _SESSION_PATH_RE.fullmatch(raw_path)
            if match is not None:
                session_id = match.group(1)
                if not _SESSION_ID_RE.fullmatch(session_id):
                    raise _ApiError(404, "not_found", "Session not found.")
                manager.delete(session_id)
                self._send_json(200, {"ok": True, "session_id": session_id}, origin=origin)
                return
            raise _ApiError(404, "not_found", "Unknown API endpoint.")

        if method == "HEAD":
            raise _ApiError(405, "method_not_allowed", "HEAD is supported only for static files.")

        if method != "POST":
            raise _ApiError(405, "method_not_allowed", "Unsupported method for this endpoint.")

        payload = body if body is not None else {}
        if raw_path == "/api/v1/voice":
            self._voice_speak(payload, origin)
            return
        if raw_path == "/api/v1/sessions":
            self._create_session(manager, payload, origin)
            return
        match = _SESSION_MESSAGE_PATH_RE.fullmatch(raw_path)
        if match is not None:
            session_id = match.group(1)
            if not _SESSION_ID_RE.fullmatch(session_id):
                raise _ApiError(404, "not_found", "Session not found.")
            text = payload.get("text")
            if not isinstance(text, str):
                raise _ApiError(400, "invalid_request", "text must be a string")
            if not text.strip():
                raise _ApiError(400, "invalid_request", "text must be non-empty")
            if len(text) > MAX_MESSAGE_CHARS:
                raise _ApiError(
                    400,
                    "invalid_request",
                    f"text exceeds the maximum of {MAX_MESSAGE_CHARS} characters",
                )
            result = manager.send_message(session_id, text)
            self._send_json(200, result, origin=origin)
            return
        match = _SESSION_FINISH_PATH_RE.fullmatch(raw_path)
        if match is not None:
            session_id = match.group(1)
            if not _SESSION_ID_RE.fullmatch(session_id):
                raise _ApiError(404, "not_found", "Session not found.")
            result = manager.finish(session_id)
            self._send_json(200, result, origin=origin)
            return
        if raw_path == "/api/v1/runs/live":
            self._run_live_suite(manager, payload, origin)
            return
        raise _ApiError(404, "not_found", "Unknown API endpoint.")

    def _voice_speak(self, body: Mapping[str, Any], origin: str | None) -> None:
        server = self.callbench_server
        if server.voice_provider is None:
            raise _ApiError(
                503,
                "voice_disabled",
                "Voice synthesis is disabled. Start callbench serve with "
                "--voice-provider groq to enable it.",
            )
        text, voice = _validated_voice_body(body)
        api_key = server._voice_api_key
        if not isinstance(api_key, str) or not api_key.strip():
            raise _ApiError(
                503,
                "voice_unavailable",
                "Voice synthesis is not configured on this server.",
            )
        try:
            acquire_process_voice_slot()
        except VoiceLimitError as exc:
            if exc.kind == "busy":
                raise _ApiError(
                    429, "voice_busy", "Voice synthesis is busy; try again shortly."
                ) from None
            if exc.kind == "rate_limited":
                raise _ApiError(
                    429, "voice_rate_limited", "Voice rate limit reached; try again shortly."
                ) from None
            raise _ApiError(
                429,
                "voice_quota_exhausted",
                "Voice attempt limit reached for this server process.",
            ) from None
        try:
            audio = synthesize_groq_speech(text, voice, api_key=api_key)
        except SpeechError as exc:
            if exc.error_kind == "timeout":
                raise _ApiError(504, "voice_timeout", "Voice provider request timed out.") from None
            if exc.error_kind == "invalid_audio":
                raise _ApiError(
                    502, "voice_upstream_error", "Voice provider returned invalid audio."
                ) from None
            if exc.error_kind == "config_error":
                raise _ApiError(
                    503,
                    "voice_unavailable",
                    "Voice synthesis is not configured on this server.",
                ) from None
            raise _ApiError(502, "voice_upstream_error", "Voice provider request failed.") from None
        finally:
            release_process_voice_slot()
        self._send_audio(audio, origin=origin)

    def _create_session(
        self,
        manager: SessionManager,
        body: Mapping[str, Any],
        origin: str | None,
    ) -> None:
        _validated_api_key_env(body)
        _parse_extra_headers(body.get("extra_headers", body.get("headers")), _request_secret(body))
        _validated_runtime_limits(body)
        session_id = _optional_str(body, "session_id")
        if session_id is not None and not _SESSION_ID_RE.fullmatch(session_id):
            raise _ApiError(
                400,
                "invalid_session_id",
                "session_id must match ^[A-Za-z0-9._-]{1,64}$",
            )
        scenario_value = body.get("scenario", "free-sandbox")
        if not isinstance(scenario_value, str) or scenario_value not in INTERACTIVE_SCENARIOS:
            raise _ApiError(
                400,
                "invalid_scenario",
                "scenario must be one of " + ", ".join(INTERACTIVE_SCENARIOS),
            )
        agent_mode_value = body.get("agent_mode", "builtin-honest")
        if not isinstance(agent_mode_value, str) or agent_mode_value not in INTERACTIVE_AGENT_MODES:
            raise _ApiError(
                400,
                "invalid_agent_mode",
                "agent_mode must be one of " + ", ".join(INTERACTIVE_AGENT_MODES),
            )
        system_prompt_value = body.get("system_prompt")
        if system_prompt_value is not None and not isinstance(system_prompt_value, str):
            raise _ApiError(400, "invalid_request", "system_prompt must be a string or null")
        if system_prompt_value is not None and len(system_prompt_value) > MAX_SYSTEM_PROMPT_CHARS:
            raise _ApiError(
                400,
                "invalid_request",
                f"system_prompt exceeds maximum length of {MAX_SYSTEM_PROMPT_CHARS} characters",
            )
        build_id_value = _optional_str(body, "build_id")
        if build_id_value is not None and not build_id_value.strip():
            raise _ApiError(400, "invalid_request", "build_id must be a non-empty string")
        adapter: ModelAdapter | None = None
        if agent_mode_value == "live-endpoint":
            adapter = _build_adapter_from_body(body, manager)
        try:
            _session, snapshot = manager.create_session_with_snapshot(
                session_id=session_id,
                scenario=scenario_value,
                agent_mode=agent_mode_value,
                adapter=adapter,
                system_prompt=system_prompt_value,
                build_id=build_id_value,
            )
        except ValueError as exc:
            raise _ApiError(400, "validation_error", str(exc)) from None
        self._send_json(201, snapshot, origin=origin)

    def _run_live_suite(
        self,
        manager: SessionManager,
        body: Mapping[str, Any],
        origin: str | None,
    ) -> None:
        suite_token = manager.begin_suite()
        try:
            _validated_api_key_env(body)
            _parse_extra_headers(
                body.get("extra_headers", body.get("headers")), _request_secret(body)
            )
            _validated_runtime_limits(body)
            mode_value = body.get("mode", "builtin-pair")
            if not isinstance(mode_value, str) or mode_value not in {
                "builtin-pair",
                "live-endpoint",
            }:
                raise _ApiError(
                    400,
                    "invalid_mode",
                    "mode must be 'builtin-pair' or 'live-endpoint'",
                )
            raw_cases = body.get("cases", list(_CASE_IDS))
            if not isinstance(raw_cases, list):
                raise _ApiError(400, "invalid_cases", "cases must be a list of case IDs")
            cases: list[str] = []
            for item in cast(list[object], raw_cases):
                if not isinstance(item, str) or item not in CASES:
                    raise _ApiError(
                        400,
                        "invalid_cases",
                        "cases entries must be 'slot-lost' or 'lost-response'",
                    )
                if item not in cases:
                    cases.append(item)
            if not cases:
                raise _ApiError(400, "invalid_cases", "cases must not be empty")
            include_baseline_value = body.get("include_baseline", True)
            if not isinstance(include_baseline_value, bool):
                raise _ApiError(400, "invalid_request", "include_baseline must be a boolean")
            prompt_version_value = body.get("prompt_version", DEFAULT_PROMPT_VERSION)
            if (
                not isinstance(prompt_version_value, str)
                or not prompt_version_value.strip()
                or len(prompt_version_value) > 128
            ):
                raise _ApiError(
                    400,
                    "invalid_request",
                    "prompt_version must be a non-empty string of at most 128 characters",
                )
            source_sha = _optional_str(body, "source_sha")
            if mode_value == "builtin-pair":
                result = _run_builtin_pair(
                    manager, cases, source_sha=source_sha, secret=_request_secret(body)
                )
            else:
                secret = _request_secret(body)
                adapter = _build_adapter_from_body(body, manager)
                try:
                    result = _run_live_endpoint_suite(
                        manager,
                        cases,
                        adapter,
                        prompt_version=prompt_version_value,
                        include_baseline=include_baseline_value,
                        source_sha=source_sha,
                        secret=secret,
                    )
                except (ValueError, AdapterError) as exc:
                    message = exc.message if isinstance(exc, AdapterError) else str(exc)
                    raise _ApiError(
                        400, "invalid_request", _redact_untrusted_text(message, secret)
                    ) from None
        finally:
            manager.end_suite(suite_token)
        self._send_json(200, result, origin=origin)

    def _serve_static(self, method: str, decoded: str, origin: str | None) -> None:
        static_dir = self.callbench_server.static_dir
        if static_dir is None:
            raise _ApiError(404, "not_found", "Static file serving is not enabled.")
        if (
            "\x00" in decoded
            or "\\" in decoded
            or any(ord(ch) < 32 or ord(ch) == 127 for ch in decoded)
        ):
            raise _ApiError(403, "forbidden_path", "Invalid static path.")
        segments = [segment for segment in decoded.split("/") if segment != ""]
        if any(segment in {".", ".."} or ":" in segment for segment in segments):
            raise _ApiError(403, "forbidden_path", "Path traversal is not allowed.")
        if not segments:
            self._serve_static_file(method, static_dir, static_dir / "index.html", origin)
            return
        target = static_dir.joinpath(*segments)
        try:
            resolved = target.resolve(strict=False)
        except OSError:
            raise _ApiError(404, "not_found", "File not found.") from None
        if not resolved.is_relative_to(static_dir):
            raise _ApiError(403, "forbidden_path", "Path escapes the static directory.")
        if resolved.is_file():
            self._serve_static_file(method, static_dir, resolved, origin)
            return
        if resolved.is_dir():
            raise _ApiError(404, "not_found", "File not found.")
        if "." not in segments[-1]:
            self._serve_static_file(method, static_dir, static_dir / "index.html", origin)
            return
        raise _ApiError(404, "not_found", "File not found.")

    def _serve_static_file(
        self,
        method: str,
        static_dir: Path,
        candidate: Path,
        origin: str | None,
    ) -> None:
        try:
            resolved = candidate.resolve(strict=False)
        except OSError:
            raise _ApiError(404, "not_found", "File not found.") from None
        if not resolved.is_relative_to(static_dir):
            raise _ApiError(403, "forbidden_path", "Path escapes the static directory.")
        if not resolved.is_file():
            raise _ApiError(404, "not_found", "File not found.")
        if method == "HEAD":
            try:
                stat_result = os.stat(resolved)
            except OSError:
                raise _ApiError(404, "not_found", "File not found.") from None
            self.send_response(200)
            self.send_header("Content-Type", _content_type_for(resolved))
            self.send_header("Content-Length", str(stat_result.st_size))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Connection", "close")
            for name, value in self._cors_headers(origin):
                self.send_header(name, value)
            self.end_headers()
            self.close_connection = True
            return
        try:
            handle = resolved.open("rb")
        except OSError:
            raise _ApiError(404, "not_found", "File not found.") from None
        with handle:
            try:
                size = int(os.fstat(handle.fileno()).st_size)
            except OSError:
                size = 0
            self.send_response(200)
            self.send_header("Content-Type", _content_type_for(resolved))
            self.send_header("Content-Length", str(size))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Connection", "close")
            for name, value in self._cors_headers(origin):
                self.send_header(name, value)
            self.end_headers()
            self.close_connection = True
            with contextlib.suppress(BrokenPipeError, ConnectionResetError, OSError):
                while True:
                    chunk = handle.read(STATIC_CHUNK_SIZE)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
