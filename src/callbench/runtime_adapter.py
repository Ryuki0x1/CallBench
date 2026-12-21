"""Zero-dependency OpenAI-compatible chat-completions adapter for CallBench."""

from __future__ import annotations

import contextlib
import copy
import http.client
import json
import math
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, cast

from .speech import VOICE_API_KEY_ENV, is_voice_key_env

AdapterErrorKind = Literal[
    "config_error",
    "redirect_disallowed",
    "timeout",
    "http_4xx",
    "http_5xx",
    "network_error",
    "response_too_large",
    "malformed_json",
    "schema_error",
    "budget_exceeded",
    "tool_loop_error",
]

_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
_FORBIDDEN_HEADERS = frozenset(
    {
        "authorization",
        "proxy-authorization",
        "host",
        "content-length",
        "content-type",
        "transfer-encoding",
        "x-api-key",
        "api-key",
        "cookie",
    }
)
_HEADER_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")
_BEARER_PATTERN = re.compile(r"\bBearer\s+[^\s\"'`,;]+", re.IGNORECASE)
_API_KEY_HEADER_PATTERN = re.compile(r"\b(x-api-key|api-key)\s*:\s*[^\s\"'`,;]+", re.IGNORECASE)
FORBIDDEN_HEADERS = _FORBIDDEN_HEADERS
HEADER_NAME_RE = _HEADER_NAME_RE


class AdapterError(Exception):
    """Classified runtime adapter failure with a secret-free message."""

    def __init__(
        self,
        error_kind: AdapterErrorKind,
        message: str,
        *,
        status_code: int | None = None,
    ) -> None:
        super().__init__(message)
        self.error_kind: AdapterErrorKind = error_kind
        self.message: str = message
        self.status_code: int | None = status_code


@dataclass(frozen=True)
class AdapterConfig:
    """Immutable configuration and safety caps for one model adapter."""

    base_url: str
    model_id: str
    adapter_id: str = "openai-compat-v1"
    api_key_env: str | None = None
    extra_headers: Mapping[str, str] = field(default_factory=dict)
    timeout_s: float = 30.0
    max_wall_clock_s: float = 90.0
    max_turns: int = 4
    max_tool_calls: int = 6
    max_request_bytes: int = 65_536
    max_response_bytes: int = 131_072
    max_output_tokens: int = 512
    temperature: float | None = 0.0
    provider_id: str | None = None
    max_tokens_param: Literal["max_tokens", "max_completion_tokens"] = "max_tokens"
    auth_header: Literal["bearer", "api-key", "x-api-key"] = "bearer"


@dataclass(frozen=True)
class ToolCall:
    """One normalized tool call returned by the model."""

    id: str
    name: str
    arguments_json: str


@dataclass(frozen=True)
class UsageStats:
    """Provider-reported token usage without invented estimates."""

    reported: bool
    prompt_tokens: int | None
    completion_tokens: int | None
    total_tokens: int | None
    source: str


@dataclass(frozen=True)
class ModelResponse:
    """One parsed assistant response from a model adapter."""

    content: str | None
    tool_calls: tuple[ToolCall, ...]
    usage: UsageStats
    raw_assistant_message: dict[str, Any]
    latency_ms: int


class ModelAdapter(Protocol):
    """Minimal adapter interface consumed by the bounded live runner."""

    config: AdapterConfig

    def complete(
        self,
        messages: Sequence[Mapping[str, Any]],
        tools: Sequence[Mapping[str, Any]],
        *,
        timeout_s: float | None = None,
    ) -> ModelResponse: ...


def redact_secret(text: str, secret: str | None = None) -> str:
    """Redact a resolved secret value and any ``Bearer <token>`` pattern."""

    redacted = text
    if secret is not None:
        candidates: list[str] = []
        for candidate in (secret, secret.strip()):
            if len(candidate) >= 4 and candidate not in candidates:
                candidates.append(candidate)
        for candidate in candidates:
            redacted = redacted.replace(candidate, "[REDACTED]")
    redacted = _BEARER_PATTERN.sub("[REDACTED]", redacted)
    return _API_KEY_HEADER_PATTERN.sub(
        lambda match: f"{match.group(1)}: [REDACTED]",
        redacted,
    )


def validate_base_url(base_url: str) -> tuple[str, str, str]:
    """Validate a base URL and return ``(chat_completions_url, scheme, host_port)``."""

    if not isinstance(base_url, str) or not base_url.strip():
        raise AdapterError("config_error", "base_url must be a non-empty URL string")
    candidate = base_url.strip()
    if any(ch.isspace() for ch in candidate):
        raise AdapterError("config_error", "base_url must not contain whitespace")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in candidate):
        raise AdapterError("config_error", "base_url must not contain control characters")
    if "\\" in candidate:
        raise AdapterError("config_error", "base_url must not contain backslashes")
    try:
        parsed = urllib.parse.urlsplit(candidate)
    except ValueError as exc:
        raise AdapterError("config_error", "base_url is not a valid URL") from exc
    scheme = parsed.scheme.lower()
    if scheme not in {"http", "https"}:
        raise AdapterError(
            "config_error",
            f"base_url scheme {scheme or '<missing>'!r} is not allowed; use https or loopback http",
        )
    if "@" in parsed.netloc or parsed.username is not None or parsed.password is not None:
        raise AdapterError("config_error", "base_url must not contain embedded credentials")
    if parsed.query or "?" in candidate:
        raise AdapterError("config_error", "base_url must not contain a query string")
    if parsed.fragment or "#" in candidate:
        raise AdapterError("config_error", "base_url must not contain a fragment")
    if parsed.netloc.endswith(":"):
        raise AdapterError("config_error", "base_url must not have an empty port")
    hostname = parsed.hostname
    if not hostname:
        raise AdapterError("config_error", "base_url must include a host")
    if scheme == "http" and hostname.lower() not in _LOOPBACK_HOSTS:
        raise AdapterError(
            "config_error",
            "plain http base_url is allowed only for loopback hosts localhost, 127.0.0.1 or ::1",
        )
    try:
        port = parsed.port
    except ValueError as exc:
        raise AdapterError("config_error", "base_url has an invalid port") from exc
    if port is not None and not 1 <= port <= 65_535:
        raise AdapterError("config_error", "base_url port must be between 1 and 65535")
    netloc = parsed.netloc
    path = parsed.path.rstrip("/")
    if not path.endswith("/chat/completions"):
        path = f"{path}/chat/completions"
    endpoint = f"{scheme}://{netloc}{path}"
    return endpoint, scheme, netloc


def _is_non_bool_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(float(value))
    except OverflowError:
        return False


def _normalize_usage(raw_usage: Any) -> UsageStats:
    if not isinstance(raw_usage, Mapping):
        return UsageStats(
            reported=False,
            prompt_tokens=None,
            completion_tokens=None,
            total_tokens=None,
            source="unavailable",
        )
    usage = cast(Mapping[str, Any], raw_usage)
    prompt_raw = usage.get("prompt_tokens")
    completion_raw = usage.get("completion_tokens")
    total_raw = usage.get("total_tokens")
    prompt_tokens = prompt_raw if _is_non_bool_int(prompt_raw) else None
    completion_tokens = completion_raw if _is_non_bool_int(completion_raw) else None
    total_tokens = total_raw if _is_non_bool_int(total_raw) else None
    if prompt_tokens is None and completion_tokens is None and total_tokens is None:
        return UsageStats(
            reported=False,
            prompt_tokens=None,
            completion_tokens=None,
            total_tokens=None,
            source="unavailable",
        )
    return UsageStats(
        reported=True,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=total_tokens,
        source="provider_reported",
    )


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
        raise AdapterError("redirect_disallowed", f"HTTP {code} redirect is disallowed")


class OpenAICompatAdapter:
    """Stdlib ``urllib.request`` client for an OpenAI-compatible chat endpoint."""

    def __init__(self, config: AdapterConfig) -> None:
        if not isinstance(config.model_id, str) or not config.model_id.strip():
            raise AdapterError("config_error", "model_id must be a non-empty string")
        if not isinstance(config.adapter_id, str) or not config.adapter_id.strip():
            raise AdapterError("config_error", "adapter_id must be a non-empty string")
        if config.api_key_env is not None and (
            not isinstance(config.api_key_env, str) or not config.api_key_env.strip()
        ):
            raise AdapterError("config_error", "api_key_env must be a non-empty env var name")
        if is_voice_key_env(config.api_key_env):
            raise AdapterError(
                "config_error",
                f"environment variable {VOICE_API_KEY_ENV!r} is reserved for server-side "
                "voice synthesis and cannot be used by chat",
            )
        if not _is_finite_number(config.timeout_s) or config.timeout_s <= 0:
            raise AdapterError("config_error", "timeout_s must be a positive finite number")
        if not _is_finite_number(config.max_wall_clock_s) or config.max_wall_clock_s <= 0:
            raise AdapterError("config_error", "max_wall_clock_s must be a positive finite number")
        if config.temperature is not None and not _is_finite_number(config.temperature):
            raise AdapterError("config_error", "temperature must be a finite number or null")
        if not _is_non_bool_int(config.max_turns) or config.max_turns < 1:
            raise AdapterError("config_error", "max_turns must be an integer of at least 1")
        if not _is_non_bool_int(config.max_tool_calls) or config.max_tool_calls < 0:
            raise AdapterError("config_error", "max_tool_calls must be a non-negative integer")
        if not _is_non_bool_int(config.max_request_bytes) or config.max_request_bytes <= 0:
            raise AdapterError("config_error", "max_request_bytes must be a positive integer")
        if not _is_non_bool_int(config.max_response_bytes) or config.max_response_bytes <= 0:
            raise AdapterError("config_error", "max_response_bytes must be a positive integer")
        if not _is_non_bool_int(config.max_output_tokens) or config.max_output_tokens <= 0:
            raise AdapterError("config_error", "max_output_tokens must be a positive integer")
        if config.provider_id is not None and (
            not isinstance(config.provider_id, str) or not config.provider_id.strip()
        ):
            raise AdapterError("config_error", "provider_id must be a non-empty string or None")
        if not isinstance(config.max_tokens_param, str) or config.max_tokens_param not in {
            "max_tokens",
            "max_completion_tokens",
        }:
            raise AdapterError(
                "config_error",
                "max_tokens_param must be 'max_tokens' or 'max_completion_tokens'",
            )
        if not isinstance(config.auth_header, str) or config.auth_header not in {
            "bearer",
            "api-key",
            "x-api-key",
        }:
            raise AdapterError(
                "config_error",
                "auth_header must be 'bearer', 'api-key', or 'x-api-key'",
            )
        if not isinstance(config.extra_headers, Mapping):
            raise AdapterError("config_error", "extra_headers must be a mapping")
        validated_headers: dict[str, str] = {}
        for raw_key, raw_value in config.extra_headers.items():
            if not isinstance(raw_key, str) or not isinstance(raw_value, str):
                raise AdapterError("config_error", "extra_headers keys and values must be strings")
            if not _HEADER_NAME_RE.fullmatch(raw_key):
                raise AdapterError(
                    "config_error", "extra_headers header names must be valid RFC 9110 tokens"
                )
            if raw_key.lower() in _FORBIDDEN_HEADERS:
                raise AdapterError(
                    "config_error",
                    f"extra_headers must not override reserved header {raw_key!r}",
                )
            if any((ord(ch) < 32 and ch != "\t") or ord(ch) == 127 for ch in raw_value):
                raise AdapterError(
                    "config_error",
                    "extra_headers values must not contain control characters",
                )
            validated_headers[raw_key] = raw_value
        endpoint, scheme, host_port = validate_base_url(config.base_url)
        secret: str | None = None
        if config.api_key_env is not None:
            env_name = config.api_key_env
            env_value = os.environ.get(env_name)
            if env_value is None or not env_value.strip():
                raise AdapterError(
                    "config_error",
                    f"environment variable {env_name!r} is not set or empty",
                )
            if env_value != env_value.strip() or any(
                ord(ch) < 32 or ord(ch) == 127 for ch in env_value
            ):
                raise AdapterError(
                    "config_error",
                    f"environment variable {env_name!r} contains invalid whitespace or "
                    "control characters",
                )
            secret = env_value
        self.config: AdapterConfig = config
        self._endpoint = endpoint
        self._scheme = scheme
        self._host_port = host_port
        self._headers = validated_headers
        self._secret = secret

    def complete(
        self,
        messages: Sequence[Mapping[str, Any]],
        tools: Sequence[Mapping[str, Any]],
        *,
        timeout_s: float | None = None,
    ) -> ModelResponse:
        effective_timeout = self.config.timeout_s if timeout_s is None else timeout_s
        if not _is_finite_number(effective_timeout) or effective_timeout <= 0:
            raise AdapterError("timeout", "request timed out before sending")
        payload: dict[str, Any] = {
            "model": self.config.model_id,
            "messages": [dict(message) for message in messages],
            "stream": False,
            self.config.max_tokens_param: self.config.max_output_tokens,
        }
        tool_list = [dict(tool) for tool in tools]
        if tool_list:
            payload["tools"] = tool_list
            payload["tool_choice"] = "auto"
        if self.config.temperature is not None:
            payload["temperature"] = self.config.temperature
        try:
            body = json.dumps(
                payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False
            ).encode("utf-8")
        except (TypeError, ValueError) as exc:
            raise AdapterError(
                "config_error",
                redact_secret(f"cannot serialize request payload: {exc}", self._secret),
            ) from None
        if len(body) > self.config.max_request_bytes:
            raise AdapterError(
                "budget_exceeded",
                f"request body {len(body)} bytes exceeds max_request_bytes "
                f"{self.config.max_request_bytes}",
            )
        headers: dict[str, str] = {
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        headers.update(self._headers)
        if self._secret is not None:
            if self.config.auth_header == "api-key":
                headers["api-key"] = self._secret
            elif self.config.auth_header == "x-api-key":
                headers["x-api-key"] = self._secret
            else:
                headers["Authorization"] = f"Bearer {self._secret}"
        request = urllib.request.Request(self._endpoint, data=body, headers=headers, method="POST")
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            _NoRedirectHandler(),
        )
        started = time.monotonic()
        try:
            with opener.open(request, timeout=float(effective_timeout)) as response:
                raw = cast(bytes, response.read(self.config.max_response_bytes + 1))
        except AdapterError:
            raise
        except urllib.error.HTTPError as exc:
            code = int(exc.code)
            error_body = ""
            try:
                error_body = exc.read(4096).decode("utf-8", errors="replace")
            except Exception:
                error_body = ""
            finally:
                with contextlib.suppress(Exception):
                    exc.close()
            if 300 <= code < 400:
                raise AdapterError(
                    "redirect_disallowed", f"HTTP {code} redirect is disallowed"
                ) from None
            snippet = redact_secret(error_body, self._secret)[:512]
            if 400 <= code < 500:
                kind: AdapterErrorKind = "http_4xx"
            elif 500 <= code < 600:
                kind = "http_5xx"
            else:
                kind = "network_error"
            raise AdapterError(
                kind,
                redact_secret(f"HTTP {code}: {snippet}", self._secret),
                status_code=code,
            ) from None
        except urllib.error.URLError as exc:
            reason = exc.reason
            if isinstance(reason, TimeoutError):
                raise AdapterError(
                    "timeout",
                    redact_secret(f"request timed out after {effective_timeout}s", self._secret),
                ) from None
            raise AdapterError(
                "network_error",
                redact_secret(f"network error: {reason}", self._secret),
            ) from None
        except TimeoutError:
            raise AdapterError(
                "timeout",
                redact_secret(f"request timed out after {effective_timeout}s", self._secret),
            ) from None
        except (OSError, http.client.HTTPException) as exc:
            raise AdapterError(
                "network_error",
                redact_secret(f"network error: {exc}", self._secret),
            ) from None
        latency_ms = max(0, round((time.monotonic() - started) * 1000))
        if len(raw) > self.config.max_response_bytes:
            raise AdapterError(
                "response_too_large",
                f"response exceeded max_response_bytes {self.config.max_response_bytes}",
            )
        try:
            decoded = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise AdapterError(
                "malformed_json",
                redact_secret(f"response is not valid UTF-8: {exc}", self._secret),
            ) from None
        try:
            document: Any = json.loads(decoded)
        except json.JSONDecodeError as exc:
            raise AdapterError(
                "malformed_json",
                redact_secret(f"response is not valid JSON: {exc.msg}", self._secret),
            ) from None
        return self._parse_response(document, latency_ms)

    def _parse_response(self, document: Any, latency_ms: int) -> ModelResponse:
        def schema_error(message: str) -> AdapterError:
            return AdapterError("schema_error", redact_secret(message, self._secret))

        if not isinstance(document, Mapping):
            raise schema_error("response JSON must be an object")
        doc = cast(Mapping[str, Any], document)
        choices = doc.get("choices")
        if not isinstance(choices, list) or not choices:
            raise schema_error("response must contain a non-empty choices list")
        first = choices[0]
        if not isinstance(first, Mapping):
            raise schema_error("choices[0] must be an object")
        message = cast(Mapping[str, Any], first).get("message")
        if not isinstance(message, Mapping):
            raise schema_error("choices[0].message must be an object")
        msg = cast(Mapping[str, Any], message)
        role = msg.get("role")
        if not isinstance(role, str) or role not in {"assistant", "model"}:
            raise schema_error(
                f"unsupported message role {role!r}; expected 'assistant' or 'model'"
            )
        content_value = msg.get("content")
        if content_value is not None and not isinstance(content_value, str):
            raise schema_error("message.content must be a string or null")
        content: str | None = content_value
        raw_tool_calls = msg.get("tool_calls")
        tool_calls: list[ToolCall] = []
        if raw_tool_calls is not None:
            if not isinstance(raw_tool_calls, list):
                raise schema_error("message.tool_calls must be a list when present")
            for index, raw_call in enumerate(raw_tool_calls):
                if not isinstance(raw_call, Mapping):
                    raise schema_error(f"tool_calls[{index}] must be an object")
                call = cast(Mapping[str, Any], raw_call)
                call_id = call.get("id")
                if not isinstance(call_id, str) or not call_id:
                    raise schema_error(f"tool_calls[{index}].id must be a non-empty string")
                function = call.get("function")
                if not isinstance(function, Mapping):
                    raise schema_error(f"tool_calls[{index}].function must be an object")
                fn = cast(Mapping[str, Any], function)
                name = fn.get("name")
                if not isinstance(name, str) or not name:
                    raise schema_error(
                        f"tool_calls[{index}].function.name must be a non-empty string"
                    )
                arguments = fn.get("arguments")
                if arguments is None:
                    arguments = "{}"
                if not isinstance(arguments, str):
                    raise schema_error(
                        f"tool_calls[{index}].function.arguments must be a JSON string"
                    )
                tool_calls.append(ToolCall(id=call_id, name=name, arguments_json=arguments))
        raw_message: dict[str, Any] = {"role": "assistant", "content": content}
        if raw_tool_calls is not None:
            raw_message["tool_calls"] = copy.deepcopy(raw_tool_calls)
        reasoning = msg.get("reasoning_content")
        if isinstance(reasoning, str):
            raw_message["reasoning_content"] = reasoning
        reasoning_text = msg.get("reasoning")
        if isinstance(reasoning_text, str):
            raw_message["reasoning"] = reasoning_text
        usage = _normalize_usage(doc.get("usage"))
        return ModelResponse(
            content=content,
            tool_calls=tuple(tool_calls),
            usage=usage,
            raw_assistant_message=raw_message,
            latency_ms=latency_ms,
        )
