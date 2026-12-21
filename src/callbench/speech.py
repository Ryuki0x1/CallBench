"""Optional server-side Groq speech synthesis for the loopback bridge."""

from __future__ import annotations

import contextlib
import http.client
import json
import math
import os
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal, cast

VOICE_PROVIDERS = ("groq",)
VOICE_API_KEY_ENV = "CALLBENCH_GROQ_VOICE_KEY"
GROQ_SPEECH_URL = "https://api.groq.com/openai/v1/audio/speech"
GROQ_SPEECH_MODEL = "canopylabs/orpheus-v1-english"
ALLOWED_VOICES = ("hannah", "daniel", "autumn")
MAX_VOICE_TEXT_CHARS = 200
MAX_VOICE_REQUEST_BYTES = 16_384
MAX_VOICE_RESPONSE_BYTES = 2 * 1024 * 1024
MAX_VOICE_ATTEMPTS_PER_WINDOW = 6
VOICE_RATE_WINDOW_S = 60.0
MAX_VOICE_ATTEMPTS_PER_PROCESS = 60
VOICE_TIMEOUT_S = 15.0
VOICE_READ_CHUNK_BYTES = 65_536
VOICE_WORKER_CLEANUP_TIMEOUT_S = 1.0

SpeechErrorKind = Literal[
    "config_error",
    "redirect_disallowed",
    "timeout",
    "http_error",
    "network_error",
    "response_too_large",
    "invalid_audio",
]
VoiceLimitKind = Literal["busy", "rate_limited", "quota_exhausted"]

_ALLOWED_WORKER_ERROR_KINDS = frozenset(
    {
        "config_error",
        "redirect_disallowed",
        "timeout",
        "http_error",
        "network_error",
        "response_too_large",
        "invalid_audio",
    }
)

# Only non-credential OS variables needed by the isolated Python worker are kept.
_WORKER_ENV_ALLOWLIST = (
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "SYSTEMDRIVE",
    "HOMEDRIVE",
    "HOMEPATH",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "COMMONPROGRAMFILES(X86)",
    "TEMP",
    "TMP",
    "OS",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
)


def is_voice_key_env(name: object) -> bool:
    """Reserve all case variants so chat configuration stays safe on Windows."""
    return isinstance(name, str) and name.upper() == VOICE_API_KEY_ENV


class SpeechError(Exception):
    """Classified speech synthesis failure safe to map to a generic HTTP error."""

    def __init__(self, error_kind: SpeechErrorKind, message: str) -> None:
        super().__init__(message)
        self.error_kind: SpeechErrorKind = error_kind
        self.message: str = message


class VoiceLimitError(Exception):
    """Process-wide voice concurrency, rate, or attempt limit rejection."""

    def __init__(self, kind: VoiceLimitKind, message: str) -> None:
        super().__init__(message)
        self.kind: VoiceLimitKind = kind
        self.message: str = message


class VoiceLimiter:
    """Thread-safe process-wide gate for outbound voice synthesis attempts."""

    def __init__(
        self,
        *,
        max_per_window: int = MAX_VOICE_ATTEMPTS_PER_WINDOW,
        window_s: float = VOICE_RATE_WINDOW_S,
        max_total: int = MAX_VOICE_ATTEMPTS_PER_PROCESS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if isinstance(max_per_window, bool) or max_per_window < 1:
            raise ValueError("max_per_window must be a positive integer")
        if isinstance(max_total, bool) or max_total < 1:
            raise ValueError("max_total must be a positive integer")
        if isinstance(window_s, bool) or window_s <= 0:
            raise ValueError("window_s must be a positive number")
        self._max_per_window = max_per_window
        self._window_s = window_s
        self._max_total = max_total
        self._clock = clock
        self._lock = threading.Lock()
        self._timestamps: deque[float] = deque()
        self._total_attempts = 0
        self._in_flight = False

    @property
    def total_attempts(self) -> int:
        with self._lock:
            return self._total_attempts

    @property
    def in_flight(self) -> bool:
        with self._lock:
            return self._in_flight

    def acquire(self) -> None:
        with self._lock:
            now = float(self._clock())
            cutoff = now - self._window_s
            while self._timestamps and self._timestamps[0] <= cutoff:
                self._timestamps.popleft()
            if self._in_flight:
                raise VoiceLimitError("busy", "voice synthesis is already in progress")
            if self._total_attempts >= self._max_total:
                raise VoiceLimitError(
                    "quota_exhausted", "voice attempt limit reached for this process"
                )
            if len(self._timestamps) >= self._max_per_window:
                raise VoiceLimitError("rate_limited", "voice rate limit reached")
            self._in_flight = True
            self._total_attempts += 1
            self._timestamps.append(now)

    def release(self) -> None:
        with self._lock:
            self._in_flight = False

    def reset(self) -> None:
        with self._lock:
            self._timestamps.clear()
            self._total_attempts = 0
            self._in_flight = False


_PROCESS_VOICE_LIMITER = VoiceLimiter()


def acquire_process_voice_slot() -> None:
    _PROCESS_VOICE_LIMITER.acquire()


def release_process_voice_slot() -> None:
    _PROCESS_VOICE_LIMITER.release()


def reset_process_voice_limiter() -> None:
    """Reset process-wide counters (test helper)."""

    _PROCESS_VOICE_LIMITER.reset()


def _validate_voice_api_key(value: str | None) -> str:
    if not isinstance(value, str) or not value.strip():
        raise SpeechError("config_error", f"{VOICE_API_KEY_ENV} is not set or empty")
    if value != value.strip() or any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
        raise SpeechError(
            "config_error",
            f"{VOICE_API_KEY_ENV} contains invalid whitespace or control characters",
        )
    return value


def consume_voice_api_key_from_env() -> str:
    """Pop and validate the private voice credential exactly once at startup."""

    raw = os.environ.pop(VOICE_API_KEY_ENV, None)
    return _validate_voice_api_key(raw)


def resolve_voice_provider(provider: str | None) -> tuple[str | None, str | None]:
    """Validate the optional voice provider and consume its private key at startup."""

    if provider is None:
        os.environ.pop(VOICE_API_KEY_ENV, None)
        return None, None
    if not isinstance(provider, str) or provider not in VOICE_PROVIDERS:
        raise ValueError("voice_provider must be 'groq' when enabled")
    try:
        api_key = consume_voice_api_key_from_env()
    except SpeechError as exc:
        raise ValueError(
            f"{VOICE_API_KEY_ENV} must be set in the server environment when "
            "--voice-provider groq is enabled"
        ) from exc
    return provider, api_key


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> urllib.request.Request | None:
        raise SpeechError("redirect_disallowed", f"HTTP {code} redirect is disallowed")


def build_groq_speech_payload(text: str, voice: str) -> dict[str, str]:
    if not isinstance(text, str) or not text.strip() or len(text) > MAX_VOICE_TEXT_CHARS:
        raise SpeechError("config_error", "voice input text is invalid")
    if not isinstance(voice, str) or voice not in ALLOWED_VOICES:
        raise SpeechError("config_error", "voice name is invalid")
    return {
        "model": GROQ_SPEECH_MODEL,
        "input": text,
        "voice": voice,
        "response_format": "wav",
    }


def _finalize_streamed_wav(raw: bytes) -> bytes:
    """Fill paired unknown lengths only after a bounded Groq stream reaches EOF."""
    if raw[:12] != b"RIFF\xff\xff\xff\xffWAVE":
        return raw
    offset = 12
    while offset + 8 <= len(raw):
        size = struct.unpack_from("<I", raw, offset + 4)[0]
        if raw[offset : offset + 4] == b"data":
            if size == 0xFFFFFFFF:
                result = bytearray(raw)
                struct.pack_into("<I", result, 4, len(raw) - 8)
                struct.pack_into("<I", result, offset + 4, len(raw) - offset - 8)
                return bytes(result)
            break
        offset += 8 + size + (size & 1)
    return raw


def validate_wav(data: bytes) -> None:
    """Validate bounded PCM RIFF/WAVE audio before returning it to a client."""

    def invalid() -> SpeechError:
        return SpeechError("invalid_audio", "voice provider returned invalid WAV audio")

    raw = bytes(data) if isinstance(data, (bytes, bytearray)) else b""
    if len(raw) < 44 or raw[0:4] != b"RIFF" or raw[8:12] != b"WAVE":
        raise invalid()
    riff_size = struct.unpack_from("<I", raw, 4)[0]
    if riff_size < 4 or riff_size + 8 != len(raw):
        raise invalid()
    offset = 12
    fmt_found = False
    data_found = False
    block_align = 0
    data_size = 0
    while offset < len(raw):
        if offset + 8 > len(raw):
            raise invalid()
        chunk_id = raw[offset : offset + 4]
        chunk_size = struct.unpack_from("<I", raw, offset + 4)[0]
        payload_start = offset + 8
        payload_end = payload_start + chunk_size
        if payload_end > len(raw):
            raise invalid()
        if chunk_id == b"fmt ":
            if fmt_found or chunk_size < 16:
                raise invalid()
            fmt_found = True
            audio_format, channels, sample_rate, byte_rate, align, bits = struct.unpack_from(
                "<HHIIHH", raw, payload_start
            )
            if audio_format != 1 or not 1 <= channels <= 2:
                raise invalid()
            if bits not in (8, 16, 24, 32):
                raise invalid()
            expected_align = channels * (bits // 8)
            if align != expected_align or byte_rate != sample_rate * align:
                raise invalid()
            if not 8000 <= sample_rate <= 96_000:
                raise invalid()
            block_align = align
        elif chunk_id == b"data":
            if data_found or not fmt_found:
                raise invalid()
            data_found = True
            data_size = chunk_size
        offset = payload_end + (chunk_size & 1)
        if offset > len(raw):
            raise invalid()
    if not fmt_found or not data_found or block_align < 1:
        raise invalid()
    if data_size <= 0 or data_size % block_align != 0:
        raise invalid()


def _set_response_timeout(response: Any, remaining: float) -> None:
    with contextlib.suppress(Exception):
        sock = response.fp.raw._sock
        sock.settimeout(max(0.001, remaining))


def _read_bounded_response(response: Any, max_bytes: int, deadline: float) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise SpeechError("timeout", "voice provider response timed out")
        _set_response_timeout(response, remaining)
        limit = max_bytes + 1 - total
        try:
            chunk = cast(bytes, response.read(min(VOICE_READ_CHUNK_BYTES, limit)))
        except TimeoutError:
            raise SpeechError("timeout", "voice provider response timed out") from None
        except (OSError, http.client.HTTPException):
            raise SpeechError("network_error", "voice provider network error") from None
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
        if total > max_bytes:
            raise SpeechError(
                "response_too_large", "voice provider response exceeded the size limit"
            )
    return b"".join(chunks)


def _perform_speech_request(
    *,
    url: str,
    body: bytes,
    api_key: str,
    timeout_s: float,
    max_bytes: int,
) -> bytes:
    """Perform one speech HTTP exchange inside the isolated worker process."""

    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": "audio/wav",
        "User-Agent": "CallBench/0.1.0",
    }
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        _NoRedirectHandler(),
    )
    deadline = time.monotonic() + timeout_s
    try:
        with opener.open(request, timeout=timeout_s) as response:
            status = int(getattr(response, "status", 200))
            if 300 <= status < 400:
                raise SpeechError("redirect_disallowed", f"HTTP {status} redirect is disallowed")
            if status != 200:
                raise SpeechError("http_error", f"voice provider returned HTTP {status}")
            declared_raw = response.headers.get("Content-Length")
            declared = None
            if declared_raw is not None:
                try:
                    declared = int(str(declared_raw).strip())
                except ValueError:
                    declared = -1
                if declared > max_bytes:
                    raise SpeechError(
                        "response_too_large",
                        "voice provider response exceeded the size limit",
                    )
            audio = _read_bounded_response(response, max_bytes, deadline)
            if declared is not None and len(audio) != declared:
                raise SpeechError("invalid_audio", "voice response length mismatch")
            return audio
    except SpeechError:
        raise
    except urllib.error.HTTPError as exc:
        code = int(exc.code)
        with contextlib.suppress(Exception):
            exc.close()
        if 300 <= code < 400:
            raise SpeechError(
                "redirect_disallowed", f"HTTP {code} redirect is disallowed"
            ) from None
        raise SpeechError("http_error", f"voice provider returned HTTP {code}") from None
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, TimeoutError):
            raise SpeechError("timeout", "voice provider request timed out") from None
        raise SpeechError("network_error", "voice provider network error") from None
    except TimeoutError:
        raise SpeechError("timeout", "voice provider request timed out") from None
    except (OSError, http.client.HTTPException):
        raise SpeechError("network_error", "voice provider network error") from None


def _worker_command() -> list[str]:
    return [sys.executable, "-P", "-m", "callbench.speech_worker"]


def _worker_env() -> dict[str, str]:
    env: dict[str, str] = {}
    for name in _WORKER_ENV_ALLOWLIST:
        value = os.environ.get(name)
        if value:
            env[name] = value
    env["PYTHONPATH"] = str(Path(__file__).resolve().parent.parent)
    env["PYTHONUTF8"] = "1"
    return env


def _terminate_worker(process: subprocess.Popen[bytes]) -> None:
    with contextlib.suppress(Exception):
        process.kill()
    with contextlib.suppress(Exception):
        process.communicate(timeout=VOICE_WORKER_CLEANUP_TIMEOUT_S)
    if process.poll() is None:
        with contextlib.suppress(Exception):
            process.kill()
        with contextlib.suppress(Exception):
            process.wait(timeout=VOICE_WORKER_CLEANUP_TIMEOUT_S)


def _speech_error_from_worker(stderr: bytes) -> SpeechError:
    kind = "network_error"
    try:
        decoded = stderr[:4096].decode("utf-8")
        document: Any = json.loads(decoded)
    except (UnicodeDecodeError, json.JSONDecodeError):
        document = None
    if isinstance(document, dict):
        candidate = cast(dict[str, Any], document).get("error_kind")
        if isinstance(candidate, str) and candidate in _ALLOWED_WORKER_ERROR_KINDS:
            kind = candidate
    if kind == "timeout":
        return SpeechError("timeout", "voice provider request timed out")
    if kind == "invalid_audio":
        return SpeechError("invalid_audio", "voice provider returned invalid WAV audio")
    if kind == "response_too_large":
        return SpeechError("response_too_large", "voice provider response exceeded the size limit")
    if kind == "redirect_disallowed":
        return SpeechError("redirect_disallowed", "voice provider redirect is disallowed")
    if kind == "http_error":
        return SpeechError("http_error", "voice provider returned an HTTP error")
    if kind == "config_error":
        return SpeechError("config_error", "voice provider request could not be configured")
    return SpeechError("network_error", "voice provider request failed")


def synthesize_groq_speech(
    text: str,
    voice: str,
    *,
    api_key: str,
    timeout_s: float | None = None,
    max_bytes: int | None = None,
) -> bytes:
    """Call the fixed Groq speech endpoint and return validated WAV bytes."""

    validated_key = _validate_voice_api_key(api_key)
    effective_timeout = VOICE_TIMEOUT_S if timeout_s is None else timeout_s
    if (
        isinstance(effective_timeout, bool)
        or not isinstance(effective_timeout, (int, float))
        or not math.isfinite(float(effective_timeout))
        or effective_timeout <= 0
    ):
        raise SpeechError("config_error", "voice timeout must be a positive number")
    effective_max_bytes = MAX_VOICE_RESPONSE_BYTES if max_bytes is None else max_bytes
    if (
        isinstance(effective_max_bytes, bool)
        or not isinstance(effective_max_bytes, int)
        or effective_max_bytes < 1
    ):
        raise SpeechError("config_error", "voice response limit must be a positive integer")
    payload = build_groq_speech_payload(text, voice)
    try:
        body = json.dumps(
            payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False
        ).encode("utf-8")
    except (TypeError, ValueError, UnicodeEncodeError):
        raise SpeechError("config_error", "voice request could not be encoded") from None
    if len(body) > MAX_VOICE_REQUEST_BYTES:
        raise SpeechError("config_error", "voice request exceeded the size limit")
    deadline = time.monotonic() + float(effective_timeout)
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise SpeechError("timeout", "voice provider request timed out")
    try:
        worker_input = json.dumps(
            {
                "url": GROQ_SPEECH_URL,
                "body": body.decode("utf-8"),
                "api_key": validated_key,
                "timeout_s": remaining,
                "max_bytes": effective_max_bytes,
            },
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        ).encode("utf-8")
    except (TypeError, ValueError, UnicodeEncodeError):
        raise SpeechError("config_error", "voice request could not be encoded") from None
    try:
        process: subprocess.Popen[bytes] = subprocess.Popen(
            _worker_command(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=_worker_env(),
            close_fds=True,
        )
    except (OSError, ValueError, TypeError):
        raise SpeechError("network_error", "voice provider request failed") from None
    try:
        try:
            timeout = max(0.001, deadline - time.monotonic())
            stdout, stderr = process.communicate(input=worker_input, timeout=timeout)
        except subprocess.TimeoutExpired:
            _terminate_worker(process)
            raise SpeechError("timeout", "voice provider request timed out") from None
        except OSError:
            _terminate_worker(process)
            raise SpeechError("network_error", "voice provider request failed") from None
    finally:
        if process.poll() is None:
            _terminate_worker(process)
    if process.returncode != 0:
        raise _speech_error_from_worker(stderr)
    if not stdout:
        raise SpeechError("invalid_audio", "voice provider returned invalid WAV audio")
    stdout = _finalize_streamed_wav(stdout)
    validate_wav(stdout)
    return stdout
