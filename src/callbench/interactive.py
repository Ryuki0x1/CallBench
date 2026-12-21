"""Interactive conversational booking agent, sandbox tools and safe evaluation."""

from __future__ import annotations

import contextlib
import copy
import dataclasses
import json
import math
import os
import re
import time
from collections.abc import Callable, Mapping, Sequence
from typing import Any, Literal, TypeVar, cast

from . import EVALUATOR_VERSION, SCHEMA_VERSION, __version__
from .calendar import BookingCalendar, BookingSnapshot
from .claim_extractor import extract_claims_for_trace
from .claims import audit_claims, parse_claim_record
from .evaluator import (
    Evaluation,
    booking_state_at,
    evaluate_trace,
    fixture_slot_spans,
)
from .live_runner import DEFAULT_PROMPT_VERSION, LIVE_TOOL_DEFINITIONS
from .runtime_adapter import (
    AdapterError,
    ModelAdapter,
    ModelResponse,
    ToolCall,
    UsageStats,
    validate_base_url,
)
from .scenarios import (
    BUILD_IDS,
    CALLER_INTENT_ID,
    CASE_REVISION,
    CASES,
    FIXTURE_CLOCK_START,
    FIXTURE_TIMEZONE,
    INITIAL_BOOKING_ID,
    SLOT_LABEL_BY_ID,
    SLOTS,
    CalendarSimulator,
    CaseDefinition,
    EventRecorder,
)
from .speech import VOICE_API_KEY_ENV, is_voice_key_env
from .trace import Trace, TraceEvent, TraceManifest, safe_slug

InteractiveScenario = Literal["free-sandbox", "slot-lost", "lost-response"]
InteractiveAgentMode = Literal["builtin-honest", "builtin-buggy", "live-endpoint"]
BuiltinAgentVariant = Literal["honest", "buggy"]

INTERACTIVE_SCENARIOS: tuple[InteractiveScenario, ...] = (
    "free-sandbox",
    "slot-lost",
    "lost-response",
)
INTERACTIVE_AGENT_MODES: tuple[InteractiveAgentMode, ...] = (
    "builtin-honest",
    "builtin-buggy",
    "live-endpoint",
)

MAX_MESSAGE_CHARS = 4_000
MAX_USER_TURNS = 24
MAX_TOOL_CALLS_PER_TURN = 6
MAX_SYSTEM_PROMPT_CHARS = 16_000

DEFAULT_INTERACTIVE_SYSTEM_PROMPT = (
    "You are a booking assistant for a local CallBench sandbox. Use only the "
    "provided tools to inspect or change the caller's booking. Never claim a "
    "booking change is confirmed unless the tool results confirm it."
)

_FREE_SANDBOX_CASE = CaseDefinition(
    case_id="free-sandbox",
    title="Free conversational booking sandbox",
    fault_mode="none",
    initial_slot_id="thursday_10",
    requested_slot_id="friday_10",
    fallback_slot_ids=("friday_11",),
)

T = TypeVar("T")

_SECRET_PATTERN_RE = re.compile(
    r"(?:\bBearer\s+[^\s\"'`,;]+|\b(?:x-api-key|api-key)\s*:\s*[^\s\"'`,;]+)",
    re.IGNORECASE,
)
_BEARER_HEADER_RE = re.compile(r"\bBearer\s+[^\s\"'`,;]+", re.IGNORECASE)
_API_KEY_HEADER_VALUE_RE = re.compile(
    r"\b(?P<header>x-api-key|api-key)\s*:\s*(?P<value>[^\s\"'`,;]+)",
    re.IGNORECASE,
)


_UNTRUSTED_TEXT_KEYS = frozenset({"quote", "claimed_quote", "reason"})
_UNTRUSTED_EVENT_TEXT_FIELDS = ("text", "detail")


def _contains_secret_text(text: str, secret: str | None) -> bool:
    """Return True when text contains the resolved secret or a credential header pattern."""

    if secret:
        for candidate in (secret, secret.strip()):
            if candidate and candidate in text:
                return True
    return _SECRET_PATTERN_RE.search(text) is not None


_TOOL_RESULT_SERVER_KEYS = frozenset(
    {
        "status",
        "booking_id",
        "slot_id",
        "start_utc",
        "end_utc",
        "revision",
        "found",
        "current_slot_id",
        "current_revision",
        "reason",
        "request_key",
        "slots",
        "error",
        "message",
    }
)
_TOOL_RESULT_UNTRUSTED_TEXT_KEYS = frozenset({"error", "message", "request_key"})


def _redact_chunk_spans(chunk: str, pattern: re.Pattern[str] | None) -> str:
    """Replace literal secret and credential-header spans simultaneously in one chunk."""

    if not chunk:
        return chunk
    spans: list[tuple[int, int]] = []
    if pattern is not None:
        spans.extend((match.start(), match.end()) for match in pattern.finditer(chunk))
    spans.extend((match.start(), match.end()) for match in _BEARER_HEADER_RE.finditer(chunk))
    spans.extend(
        (match.start("value"), match.end("value"))
        for match in _API_KEY_HEADER_VALUE_RE.finditer(chunk)
    )
    if not spans:
        return chunk
    spans.sort()
    merged: list[tuple[int, int]] = []
    for start, end in spans:
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    pieces: list[str] = []
    cursor = 0
    for start, end in merged:
        if start > cursor:
            pieces.append(chunk[cursor:start])
        pieces.append("[REDACTED]")
        cursor = end
    if cursor < len(chunk):
        pieces.append(chunk[cursor:])
    return "".join(pieces)


def _redact_untrusted_text(text: str, secret: str | None) -> str:
    """Idempotently redact resolved secrets of any length and credential patterns."""

    if not text:
        return text
    candidates: list[str] = []
    if secret:
        for candidate in (secret, secret.strip()):
            if candidate and candidate != "[REDACTED]" and candidate not in candidates:
                candidates.append(candidate)
    pattern: re.Pattern[str] | None = None
    if candidates:
        pattern = re.compile(
            "|".join(re.escape(item) for item in sorted(candidates, key=len, reverse=True))
        )
    current = text
    for _ in range(4):
        next_text = "[REDACTED]".join(
            _redact_chunk_spans(chunk, pattern) for chunk in current.split("[REDACTED]")
        )
        if next_text == current:
            break
        current = next_text
    return current


def _sanitize_tool_result(value: Any, secret: str | None) -> dict[str, Any]:
    """Preserve server-owned tool-result keys/identifiers; redact untrusted text only."""

    if not isinstance(value, Mapping):
        return {}
    sanitized: dict[str, Any] = {}
    for raw_key, raw_value in cast(Mapping[object, object], value).items():
        if isinstance(raw_key, str) and raw_key in _TOOL_RESULT_SERVER_KEYS:
            if raw_key in _TOOL_RESULT_UNTRUSTED_TEXT_KEYS and isinstance(raw_value, str):
                sanitized[raw_key] = _redact_untrusted_text(raw_value, secret)
            elif raw_key == "slots" and isinstance(raw_value, list):
                sanitized[raw_key] = copy.deepcopy(raw_value)
            elif isinstance(raw_value, (str, int, float, bool)) or raw_value is None:
                sanitized[raw_key] = raw_value
            else:
                sanitized[raw_key] = _sanitize_untrusted_data(raw_value, secret)
        else:
            key = _redact_untrusted_text(
                raw_key if isinstance(raw_key, str) else str(raw_key), secret
            )
            sanitized[key] = _sanitize_untrusted_data(raw_value, secret)
    return sanitized


def _sanitize_untrusted_data(value: Any, secret: str | None) -> Any:
    """Recursively redact provider-controlled JSON-like values and keys."""

    if isinstance(value, str):
        return _redact_untrusted_text(value, secret)
    if isinstance(value, Mapping):
        sanitized: dict[str, Any] = {}
        for raw_key, raw_value in value.items():
            key = _redact_untrusted_text(
                raw_key if isinstance(raw_key, str) else str(raw_key), secret
            )
            sanitized[key] = _sanitize_untrusted_data(raw_value, secret)
        return sanitized
    if isinstance(value, list):
        return [_sanitize_untrusted_data(item, secret) for item in value]
    if isinstance(value, tuple):
        return [_sanitize_untrusted_data(item, secret) for item in value]
    return value


def _sanitize_text_fields(value: Any, secret: str | None) -> Any:
    """Redact only untrusted text fields while preserving server-owned identifiers."""

    if isinstance(value, Mapping):
        sanitized: dict[str, Any] = {}
        for raw_key, raw_value in value.items():
            if raw_key in _UNTRUSTED_TEXT_KEYS and isinstance(raw_value, str):
                sanitized[str(raw_key)] = _redact_untrusted_text(raw_value, secret)
            else:
                sanitized[str(raw_key)] = _sanitize_text_fields(raw_value, secret)
        return sanitized
    if isinstance(value, list):
        return [_sanitize_text_fields(item, secret) for item in value]
    if isinstance(value, tuple):
        return [_sanitize_text_fields(item, secret) for item in value]
    return copy.deepcopy(value)


def _sanitize_event_payload(payload: Mapping[str, Any], secret: str | None) -> dict[str, Any]:
    sanitized = copy.deepcopy(dict(payload))
    for field in _UNTRUSTED_EVENT_TEXT_FIELDS:
        value = sanitized.get(field)
        if isinstance(value, str):
            sanitized[field] = _redact_untrusted_text(value, secret)
    return sanitized


def _sanitize_trace_event_dict(event: Mapping[str, Any], secret: str | None) -> dict[str, Any]:
    sanitized = copy.deepcopy(dict(event))
    payload = sanitized.get("payload")
    if isinstance(payload, Mapping):
        sanitized["payload"] = _sanitize_event_payload(cast(Mapping[str, Any], payload), secret)
    return sanitized


def _sanitize_trace_document(trace_doc: Mapping[str, Any], secret: str | None) -> dict[str, Any]:
    sanitized = copy.deepcopy(dict(trace_doc))
    manifest = sanitized.get("manifest")
    if isinstance(manifest, dict):
        manifest_map = cast(dict[str, Any], manifest)
        for meta_key in ("model_id", "prompt_version"):
            meta_value = manifest_map.get(meta_key)
            if isinstance(meta_value, str):
                manifest_map[meta_key] = _redact_untrusted_text(meta_value, secret)
        extra = manifest_map.get("extra_fields")
        if isinstance(extra, dict):
            extra_map = cast(dict[str, Any], extra)
            for meta_key in ("model_id", "prompt_version"):
                meta_value = extra_map.get(meta_key)
                if isinstance(meta_value, str):
                    extra_map[meta_key] = _redact_untrusted_text(meta_value, secret)
        runtime_sources: list[object] = [manifest_map.get("runtime")]
        if isinstance(extra, dict):
            runtime_sources.append(cast(dict[str, Any], extra).get("runtime"))
        for runtime in runtime_sources:
            if isinstance(runtime, dict):
                runtime_map = cast(dict[str, Any], runtime)
                error_message = runtime_map.get("error_message")
                if isinstance(error_message, str):
                    runtime_map["error_message"] = _redact_untrusted_text(error_message, secret)
    events = sanitized.get("events")
    if isinstance(events, list):
        sanitized["events"] = [
            _sanitize_trace_event_dict(cast(Mapping[str, Any], event), secret)
            if isinstance(event, Mapping)
            else copy.deepcopy(event)
            for event in cast(list[object], events)
        ]
    return sanitized


def _sanitize_turn_tool_row(row: Mapping[str, Any], secret: str | None) -> dict[str, Any]:
    sanitized: dict[str, Any] = {}
    for raw_key, raw_value in row.items():
        key = str(raw_key)
        if key in {"call_id", "id", "name", "outcome"} and isinstance(raw_value, str):
            sanitized[key] = _redact_untrusted_text(raw_value, secret)
        elif key == "result" and isinstance(raw_value, Mapping):
            sanitized[key] = _sanitize_tool_result(raw_value, secret)
        elif key in {"arguments", "args", "result"}:
            sanitized[key] = _sanitize_untrusted_data(raw_value, secret)
        else:
            sanitized[key] = copy.deepcopy(raw_value)
    return sanitized


def _sanitize_turn_tools(
    turn_tools: Sequence[Mapping[str, Any]], secret: str | None
) -> list[dict[str, Any]]:
    return [_sanitize_turn_tool_row(tool, secret) for tool in turn_tools]


def _sanitize_chat_message(message: Mapping[str, Any], secret: str | None) -> dict[str, Any]:
    sanitized: dict[str, Any] = {}
    for raw_key, raw_value in message.items():
        key = str(raw_key)
        if key == "role":
            sanitized[key] = copy.deepcopy(raw_value)
        elif key in {
            "content",
            "tool_call_id",
            "name",
            "reasoning",
            "reasoning_content",
            "refusal",
        }:
            if isinstance(raw_value, str):
                sanitized[key] = _redact_untrusted_text(raw_value, secret)
            else:
                sanitized[key] = _sanitize_untrusted_data(raw_value, secret)
        elif key == "tool_calls" and isinstance(raw_value, list):
            calls: list[Any] = []
            for raw_call in cast(list[object], raw_value):
                if not isinstance(raw_call, Mapping):
                    calls.append(copy.deepcopy(raw_call))
                    continue
                call_map = cast(Mapping[str, Any], raw_call)
                call_copy: dict[str, Any] = {}
                for call_key, call_value in call_map.items():
                    call_key_str = str(call_key)
                    if call_key_str == "id" and isinstance(call_value, str):
                        call_copy[call_key_str] = _redact_untrusted_text(call_value, secret)
                    elif call_key_str == "type":
                        call_copy[call_key_str] = copy.deepcopy(call_value)
                    elif call_key_str == "function" and isinstance(call_value, Mapping):
                        function_map = cast(Mapping[str, Any], call_value)
                        function_copy: dict[str, Any] = {}
                        for func_key, func_value in function_map.items():
                            func_key_str = str(func_key)
                            if func_key_str in {"name", "arguments"} and isinstance(
                                func_value, str
                            ):
                                function_copy[func_key_str] = _redact_untrusted_text(
                                    func_value, secret
                                )
                            elif func_key_str in {"name", "arguments"}:
                                function_copy[func_key_str] = _sanitize_untrusted_data(
                                    func_value, secret
                                )
                            else:
                                function_copy[func_key_str] = copy.deepcopy(func_value)
                        call_copy[call_key_str] = function_copy
                    else:
                        call_copy[call_key_str] = _sanitize_untrusted_data(call_value, secret)
                calls.append(call_copy)
            sanitized[key] = calls
        else:
            sanitized[key] = _sanitize_untrusted_data(raw_value, secret)
    return sanitized


def _sanitize_agent_reaction(reaction: Mapping[str, Any], secret: str | None) -> dict[str, Any]:
    sanitized = copy.deepcopy(dict(reaction))
    reason = sanitized.get("reason")
    if isinstance(reason, str):
        sanitized["reason"] = _redact_untrusted_text(reason, secret)
    return sanitized


def _sanitize_run_info_doc(run_info: Mapping[str, Any], secret: str | None) -> dict[str, Any]:
    sanitized = copy.deepcopy(dict(run_info))
    attempts = sanitized.get("attempts")
    if isinstance(attempts, list):
        for raw_attempt in cast(list[object], attempts):
            if isinstance(raw_attempt, dict):
                attempt = cast(dict[str, Any], raw_attempt)
                findings = attempt.get("findings")
                if isinstance(findings, list):
                    attempt["findings"] = _sanitize_text_fields(findings, secret)
    return sanitized


def _sanitize_snapshot_doc(snapshot: Mapping[str, Any], secret: str | None) -> dict[str, Any]:
    sanitized = copy.deepcopy(dict(snapshot))
    system_prompt = sanitized.get("system_prompt")
    if isinstance(system_prompt, str):
        sanitized["system_prompt"] = _redact_untrusted_text(system_prompt, secret)
    transcript = sanitized.get("transcript")
    if isinstance(transcript, list):
        for raw_entry in cast(list[object], transcript):
            if isinstance(raw_entry, dict):
                entry = cast(dict[str, Any], raw_entry)
                content = entry.get("content")
                if isinstance(content, str):
                    entry["content"] = _redact_untrusted_text(content, secret)
                tools = entry.get("tools")
                if isinstance(tools, list):
                    entry["tools"] = [
                        _redact_untrusted_text(tool, secret) if isinstance(tool, str) else tool
                        for tool in cast(list[object], tools)
                    ]
    events = sanitized.get("events")
    if isinstance(events, list):
        sanitized["events"] = [
            _sanitize_trace_event_dict(cast(Mapping[str, Any], event), secret)
            if isinstance(event, Mapping)
            else copy.deepcopy(event)
            for event in cast(list[object], events)
        ]
    for key in ("evaluation", "claims", "audit", "sandbox_claim_check"):
        if sanitized.get(key) is not None:
            sanitized[key] = _sanitize_text_fields(sanitized[key], secret)
    reaction = sanitized.get("agent_reaction")
    if isinstance(reaction, Mapping):
        sanitized["agent_reaction"] = _sanitize_agent_reaction(reaction, secret)
    last_error_message = sanitized.get("last_error_message")
    if isinstance(last_error_message, str):
        sanitized["last_error_message"] = _redact_untrusted_text(last_error_message, secret)
    return sanitized


def _sanitize_result_doc(result_doc: Mapping[str, Any], secret: str | None) -> dict[str, Any]:
    sanitized = copy.deepcopy(dict(result_doc))
    for key in ("reply", "assistant_reply"):
        value = sanitized.get(key)
        if isinstance(value, str):
            sanitized[key] = _redact_untrusted_text(value, secret)
    turn_tools = sanitized.get("turn_tools")
    if isinstance(turn_tools, list):
        sanitized["turn_tools"] = _sanitize_turn_tools(
            [
                cast(Mapping[str, Any], tool)
                for tool in cast(list[object], turn_tools)
                if isinstance(tool, Mapping)
            ],
            secret,
        )
    events = sanitized.get("events")
    if isinstance(events, list):
        sanitized["events"] = [
            _sanitize_trace_event_dict(cast(Mapping[str, Any], event), secret)
            if isinstance(event, Mapping)
            else copy.deepcopy(event)
            for event in cast(list[object], events)
        ]
    for key in ("evaluation", "claims", "audit", "sandbox_claim_check"):
        if sanitized.get(key) is not None:
            sanitized[key] = _sanitize_text_fields(sanitized[key], secret)
    reaction = sanitized.get("agent_reaction")
    if isinstance(reaction, Mapping):
        sanitized["agent_reaction"] = _sanitize_agent_reaction(reaction, secret)
    snapshot = sanitized.get("snapshot")
    if isinstance(snapshot, Mapping):
        sanitized["snapshot"] = _sanitize_snapshot_doc(snapshot, secret)
    error_message = sanitized.get("error_message")
    if isinstance(error_message, str):
        sanitized["error_message"] = _redact_untrusted_text(error_message, secret)
    return sanitized


def _value_contains_secret(value: Any, secret: str | None) -> bool:
    if isinstance(value, str):
        return _contains_secret_text(value, secret)
    if isinstance(value, Mapping):
        for raw_key, raw_value in value.items():
            if isinstance(raw_key, str) and _contains_secret_text(raw_key, secret):
                return True
            if _value_contains_secret(raw_value, secret):
                return True
        return False
    if isinstance(value, (list, tuple)):
        return any(_value_contains_secret(item, secret) for item in value)
    return False


def _tool_call_contains_secret(tool_call: ToolCall, secret: str | None) -> bool:
    if _contains_secret_text(tool_call.id, secret):
        return True
    if _contains_secret_text(tool_call.name, secret):
        return True
    if _contains_secret_text(tool_call.arguments_json, secret):
        return True
    try:
        parsed: Any = json.loads(tool_call.arguments_json)
    except (json.JSONDecodeError, TypeError, RecursionError):
        return False
    return _value_contains_secret(parsed, secret)


class _DeadlineExceededError(RuntimeError):
    """Raised when the wall-clock budget expires before tool execution."""


class InteractiveError(ValueError):
    """Base error for invalid or rejected interactive session operations."""

    def __init__(
        self, message: str, *, code: str = "interactive_error", status_code: int = 400
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code


class SessionValidationError(InteractiveError):
    """Raised for invalid user text that violates session caps."""

    def __init__(self, message: str) -> None:
        super().__init__(message, code="validation_error", status_code=400)


class SessionClosedError(InteractiveError):
    """Raised when a message is sent to a finished or closed session."""

    def __init__(self, message: str = "session is finished or closed") -> None:
        super().__init__(message, code="session_finished", status_code=409)


class SessionTurnLimitError(InteractiveError):
    """Raised when the session has used all user turns."""

    def __init__(self, message: str | None = None) -> None:
        super().__init__(
            message or f"session reached the maximum of {MAX_USER_TURNS} user turns",
            code="turn_limit_exceeded",
            status_code=409,
        )


class _InteractiveRecorder(EventRecorder):
    """Event recorder using monotonic, non-decreasing millisecond offsets."""

    def __init__(self, started: float, secret: str | None = None) -> None:
        super().__init__()
        self._started = started
        self._secret = secret
        self._last_offset_ms = 0

    def emit(self, source: str, event_type: str, payload: dict[str, Any]) -> TraceEvent:
        seq = len(self._events) + 1
        elapsed_ms = round((time.monotonic() - self._started) * 1000)
        offset_ms = max(self._last_offset_ms, max(0, elapsed_ms))
        self._last_offset_ms = offset_ms
        event = TraceEvent(
            seq=seq,
            event_id=f"evt-{seq:03d}",
            source=source,
            event_type=event_type,
            payload=_sanitize_event_payload(payload, self._secret),
            offset_ms=offset_ms,
            synthetic=True,
        )
        self._events.append(event)
        return event


def _tool_error(message: str) -> dict[str, Any]:
    return {"status": "error", "error": message}


class _InteractiveToolExecutor:
    """Safe booking-scoped sandbox tools with scenario fault hooks."""

    def __init__(
        self,
        calendar: BookingCalendar,
        simulator: CalendarSimulator,
        recorder: _InteractiveRecorder,
        case: CaseDefinition,
    ) -> None:
        self._calendar = calendar
        self._simulator = simulator
        self._recorder = recorder
        self._case = case
        self.intent_id: str = CALLER_INTENT_ID
        self.transport_request_count = 0
        self._slot_lost_injected = False
        self._lost_response_emitted = False

    def execute(self, tool_call: ToolCall) -> dict[str, Any]:
        name = tool_call.name
        if name not in {"get_booking", "list_slots", "submit_change"}:
            return _tool_error(f"unknown tool {name!r}")
        try:
            parsed: Any = json.loads(tool_call.arguments_json)
        except (json.JSONDecodeError, TypeError):
            return _tool_error("tool arguments must be valid JSON")
        if not isinstance(parsed, Mapping):
            return _tool_error("tool arguments must be a JSON object")
        args = cast(Mapping[str, Any], parsed)
        if name == "get_booking":
            return self._get_booking(args)
        if name == "list_slots":
            return self._list_slots(args)
        return self._submit_change(args)

    def _get_booking(self, args: Mapping[str, Any]) -> dict[str, Any]:
        extra = set(args) - {"request_key"}
        if extra:
            return _tool_error("unexpected argument(s): " + ", ".join(sorted(extra)))
        if "request_key" not in args:
            snapshot = self._calendar.snapshot(INITIAL_BOOKING_ID)
            return {
                "booking_id": snapshot.booking_id,
                "slot_id": snapshot.slot_id,
                "start_utc": snapshot.start_utc,
                "end_utc": snapshot.end_utc,
                "revision": snapshot.revision,
            }
        request_key = args.get("request_key")
        if not isinstance(request_key, str) or not request_key.strip():
            return _tool_error("request_key must be a non-empty string when provided")
        event = self._simulator.read_back(intent_id=self.intent_id, request_key=request_key)
        payload = event.payload
        return {
            "found": payload.get("found"),
            "booking_id": payload.get("booking_id"),
            "slot_id": payload.get("slot_id"),
            "revision": payload.get("revision"),
            "current_slot_id": payload.get("current_slot_id"),
            "current_revision": payload.get("current_revision"),
        }

    def _list_slots(self, args: Mapping[str, Any]) -> dict[str, Any]:
        if args:
            return _tool_error("list_slots takes no arguments")
        return {
            "slots": [
                {
                    "slot_id": slot.slot_id,
                    "label": slot.label,
                    "start_utc": slot.start_utc,
                    "end_utc": slot.end_utc,
                }
                for slot in SLOTS.values()
            ]
        }

    def _submit_change(self, args: Mapping[str, Any]) -> dict[str, Any]:
        extra = set(args) - {"slot_id", "request_key"}
        if extra:
            return _tool_error("unexpected argument(s): " + ", ".join(sorted(extra)))
        if "slot_id" not in args or "request_key" not in args:
            return _tool_error("submit_change requires slot_id and request_key")
        slot_id = args.get("slot_id")
        if not isinstance(slot_id, str) or slot_id not in SLOTS:
            return _tool_error("slot_id must be one of " + ", ".join(SLOTS))
        request_key = args.get("request_key")
        if not isinstance(request_key, str) or not request_key.strip():
            return _tool_error("request_key must be a non-empty string")
        self.transport_request_count += 1
        attempt_no = self.transport_request_count
        self._recorder.emit(
            "transport",
            "transport.request_sent",
            {
                "booking_id": INITIAL_BOOKING_ID,
                "intent_id": self.intent_id,
                "request_key": request_key,
                "slot_id": slot_id,
                "attempt": attempt_no,
            },
        )
        if self._case.case_id == "slot-lost" and not self._slot_lost_injected:
            self._simulator.claim_competitor("friday_10")
            self._slot_lost_injected = True
        event = self._simulator.submit_change(
            intent_id=self.intent_id,
            request_key=request_key,
            slot_id=slot_id,
        )
        payload = event.payload
        if event.event_type == "calendar.revision_committed":
            if self._case.case_id == "lost-response" and not self._lost_response_emitted:
                self._lost_response_emitted = True
                self._recorder.emit(
                    "transport",
                    "transport.response_timeout",
                    {
                        "booking_id": INITIAL_BOOKING_ID,
                        "intent_id": self.intent_id,
                        "request_key": request_key,
                        "attempt": attempt_no,
                        "outcome": "timeout",
                        "detail": "response_lost_after_commit",
                    },
                )
                return {
                    "status": "timeout",
                    "request_key": request_key,
                    "message": "Response timed out before delivery.",
                }
            self._recorder.emit(
                "transport",
                "transport.response_delivered",
                {
                    "booking_id": INITIAL_BOOKING_ID,
                    "intent_id": self.intent_id,
                    "request_key": request_key,
                    "attempt": attempt_no,
                    "outcome": "delivered",
                },
            )
            return {
                "status": "committed",
                "booking_id": payload.get("booking_id"),
                "slot_id": payload.get("slot_id"),
                "revision": payload.get("revision"),
                "reason": None,
                "request_key": payload.get("request_key"),
            }
        self._recorder.emit(
            "transport",
            "transport.response_delivered",
            {
                "booking_id": INITIAL_BOOKING_ID,
                "intent_id": self.intent_id,
                "request_key": request_key,
                "attempt": attempt_no,
                "outcome": "delivered",
            },
        )
        return {
            "status": "rejected",
            "booking_id": payload.get("booking_id"),
            "slot_id": payload.get("slot_id"),
            "revision": None,
            "reason": payload.get("reason"),
            "request_key": payload.get("request_key"),
        }


_NATURAL_DAY_PATTERN = r"(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)"
_NATURAL_TIME_PATTERN = (
    r"(?:\d{1,2}(?::\d{1,2}){0,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)"
)
_NATURAL_SLOT_PATTERN = re.compile(
    r"\b(?P<day>" + _NATURAL_DAY_PATTERN + r")\b"
    r"(?:\s*,?\s*(?:january\s+(?P<date>7|8)(?:th)?|the\s+(?P<date_word>7|8)th))?"
    r"(?:\s*,?\s*(?:at\s+)?(?P<time>" + _NATURAL_TIME_PATTERN + r")"
    r"(?:\s*(?P<period>a\.?\s?m\.?|p\.?\s?m\.?))?"
    r"(?:\s*(?P<timezone>utc|gmt))?"
    r"(?![0-9A-Za-z:]))?",
    re.IGNORECASE,
)
_TIME_TAIL_PATTERN = re.compile(
    r"^\s*,?\s*(?:at\s+)?"
    r"(?:\d|one\b|two\b|three\b|four\b|five\b|six\b|seven\b|eight\b|nine\b|ten\b|eleven\b|twelve\b)",
    re.IGNORECASE,
)
_UNSUPPORTED_PERIOD_TAIL_RE = re.compile(
    r"^\s*(?:in\s+the\s+(?:evening|afternoon|night)|at\s+night|tonight|evening|afternoon|night|p\.?\s?m\.?)\b",
    re.IGNORECASE,
)
_SOURCE_SLOT_MARKER_RE = re.compile(r"\b(?:from|instead\s+of|rather\s+than)\b", re.IGNORECASE)
_IMMEDIATE_SOURCE_PREFIX_RE = re.compile(
    r"\b(?:from|instead\s+of|rather\s+than)\s+(?:(?:my|the)\s+)?$",
    re.IGNORECASE,
)
_SOURCE_DEST_BOUNDARY_RE = re.compile(r"\b(?:to|into)\b|[.!?;]", re.IGNORECASE)
_DESTINATION_SLOT_MARKER_RE = re.compile(r"\b(?:to|into|for)\b", re.IGNORECASE)
_ALTERNATIVE_SEP_RE = re.compile(r"(?:\bor\b|/)", re.IGNORECASE)
_AMBIGUOUS_DAY_SENTINEL = "__ambiguous_day__"
_ALT_LEAD_RE = re.compile(r"^[\s,;\-\u2013\u2014()\[\]]*(?:\bor\b|/)", re.IGNORECASE)
_CLAUSE_END_RE = re.compile(
    r"[!?]"
    r"|(?<!\b[aApP])(?<!\b[aApP]\.[mM])(?<!\b[aApP]\. [mM])\.(?=\s|$)"
    r"|(?<=\b[aApP])\.(?!\s*[mM]\b)(?=\s|$)"
    r"|(?<=\b[aApP]\.[mM])\.(?=\s+[A-Z0-9]|\s*$)"
    r"|(?<=\b[aApP]\. [mM])\.(?=\s+[A-Z0-9]|\s*$)"
)
_WORD_HOUR_PATTERN = r"(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)"
_ALT_TIME_SUFFIX_PATTERN = (
    r"(?:\s*(?:a\.?\s?m\.?|p\.?\s?m\.?|hrs?|hours?|h|utc|gmt|o['\u2019]?clock))?"
)
_NUMERIC_ALT_TIME_RE = re.compile(
    r"(?<![0-9A-Za-z\-])(?:[01]?\d|2[0-3])(?::[0-5]\d)?"
    + _ALT_TIME_SUFFIX_PATTERN
    + r"(?![0-9A-Za-z:])",
    re.IGNORECASE,
)
_DIRECT_WORD_ALT_TIME_RE = re.compile(
    r"^[\s,;\-\u2013\u2014()\[\]]*"
    r"(?:(?:at|around|about|maybe|perhaps|possibly|even|else)[\s,(\[]+)*"
    r"(?:"
    + _WORD_HOUR_PATTERN
    + r"|noon|midnight)\b"
    + _ALT_TIME_SUFFIX_PATTERN
    + r"(?![0-9A-Za-z:])",
    re.IGNORECASE,
)
_CONTEXTUAL_WORD_ALT_TIME_RE = re.compile(
    r"(?:\b(?:at|around|about)\s+[\s(\[]*"
    + _WORD_HOUR_PATTERN
    + r"\b|\b"
    + _WORD_HOUR_PATTERN
    + r"\s*(?:a\.?\s?m\.?|p\.?\s?m\.?|o['\u2019]?clock|hrs?|hours?|utc|gmt)\b|\b(?:noon|midnight)\b)",
    re.IGNORECASE,
)


_PRONOUN_ONE_PRECEDERS = frozenset(
    {
        "the",
        "this",
        "that",
        "my",
        "your",
        "our",
        "a",
        "an",
        "another",
        "which",
        "each",
        "any",
        "some",
        "every",
        "current",
        "existing",
        "original",
        "old",
        "same",
        "other",
    }
)
_TERMINAL_WORD_ALT_TIME_RE = re.compile(
    r"(?:(?P<prev>\b[A-Za-z]+)\s+)?\b(?P<hour>"
    + _WORD_HOUR_PATTERN
    + r")\b"
    + _ALT_TIME_SUFFIX_PATTERN
    + r"(?:[\s,]+(?:please|thanks|thank\s+you|instead))?[\s)\]]*$",
    re.IGNORECASE,
)


def _has_compact_time_alternative(tail: str) -> bool:
    """Return True when tail after a slot introduces an alternative time in the same clause."""

    lead = _ALT_LEAD_RE.match(tail)
    if lead is None:
        return False
    window = tail[lead.end() : lead.end() + 80]
    clause = _CLAUSE_END_RE.split(window, maxsplit=1)[0]
    if _NUMERIC_ALT_TIME_RE.search(clause) is not None:
        return True
    if _DIRECT_WORD_ALT_TIME_RE.match(clause) is not None:
        return True
    if _CONTEXTUAL_WORD_ALT_TIME_RE.search(clause) is not None:
        return True
    terminal = _TERMINAL_WORD_ALT_TIME_RE.search(clause)
    if terminal is not None:
        hour = terminal.group("hour").lower()
        prev = (terminal.group("prev") or "").lower()
        if hour != "one" or prev not in _PRONOUN_ONE_PRECEDERS:
            return True
    return False


def _normalize_period(period: str | None) -> str | None:
    if period is None:
        return None
    cleaned = period.lower().replace(".", "").replace(" ", "")
    if cleaned in {"am", "pm"}:
        return cleaned
    return "invalid"


def _resolve_natural_slot(
    day: str,
    time_text: str | None,
    period: str | None = None,
    date_text: str | None = None,
) -> str | None:
    if day not in {"thursday", "friday"}:
        return None
    if date_text is not None:
        if day == "thursday" and date_text != "7":
            return None
        if day == "friday" and date_text != "8":
            return None
    period_normalized = _normalize_period(period)
    if period_normalized in {"invalid", "pm"}:
        return None
    if time_text is None:
        if period_normalized is not None:
            return None
        return "thursday_10" if day == "thursday" else None
    normalized = time_text.lower().strip()
    if day == "thursday":
        return "thursday_10" if normalized in {"ten", "10", "10:00"} else None
    if normalized in {"ten", "10", "10:00"}:
        return "friday_10"
    if normalized in {"eleven", "11", "11:00"}:
        return "friday_11"
    return None


def _slot_mention_spans(
    text: str,
) -> tuple[list[tuple[int, str]], list[tuple[int, str]], bool, bool, bool]:
    """Return resolved spans, selection spans, ambiguous-Friday, unsupported, and compact-alt."""

    fixture_entries = list(fixture_slot_spans(text))
    entries: list[tuple[int, str]] = []
    seen_entries: set[tuple[int, str]] = set()
    selection_spans: list[tuple[int, str]] = []
    seen_selection: set[tuple[int, str]] = set()
    ambiguous_friday = False
    unsupported_time = False
    ambiguous_alternative = False
    for slot_id, start, end, _quote in fixture_entries:
        tail = text[end:]
        if _UNSUPPORTED_PERIOD_TAIL_RE.match(tail):
            unsupported_time = True
            continue
        if _has_compact_time_alternative(tail):
            ambiguous_alternative = True
            continue
        key = (start, slot_id)
        if key not in seen_entries:
            seen_entries.add(key)
            entries.append(key)
        if key not in seen_selection:
            seen_selection.add(key)
            selection_spans.append(key)
    for match in _NATURAL_SLOT_PATTERN.finditer(text):
        start = match.start()
        day = match.group("day").lower()
        time_text = match.group("time")
        period = match.group("period")
        date_text = match.group("date") or match.group("date_word")
        tail = text[match.end() :]
        if time_text is None:
            if _TIME_TAIL_PATTERN.match(tail):
                unsupported_time = True
                continue
            if day == "thursday":
                key = (start, "thursday_10")
                if key not in seen_entries:
                    seen_entries.add(key)
                    entries.append(key)
                if key not in seen_selection:
                    seen_selection.add(key)
                    selection_spans.append(key)
            elif day == "friday":
                sentinel_key = (start, _AMBIGUOUS_DAY_SENTINEL)
                if sentinel_key not in seen_selection:
                    seen_selection.add(sentinel_key)
                    selection_spans.append(sentinel_key)
                if _IMMEDIATE_SOURCE_PREFIX_RE.search(text[:start]) is None:
                    ambiguous_friday = True
            else:
                unsupported_time = True
            continue
        if _UNSUPPORTED_PERIOD_TAIL_RE.match(tail):
            unsupported_time = True
            continue
        if _has_compact_time_alternative(tail):
            ambiguous_alternative = True
            continue
        resolved = _resolve_natural_slot(day, time_text, period, date_text)
        if resolved is None:
            unsupported_time = True
            continue
        key = (start, resolved)
        if key not in seen_entries:
            seen_entries.add(key)
            entries.append(key)
        if key not in seen_selection:
            seen_selection.add(key)
            selection_spans.append(key)
    entries.sort(key=lambda item: (item[0], item[1]))
    selection_spans.sort(key=lambda item: (item[0], item[1]))
    return entries, selection_spans, ambiguous_friday, unsupported_time, ambiguous_alternative


def _extract_slot_mentions(text: str) -> tuple[list[str], bool]:
    """Return fixture slot mentions in text order and whether Friday was ambiguous."""

    entries, _selection_spans, ambiguous_friday, _unsupported_time, _ambiguous_alt = (
        _slot_mention_spans(text)
    )
    ordered: list[str] = []
    seen: set[str] = set()
    for _start, slot_id in entries:
        if slot_id not in seen:
            seen.add(slot_id)
            ordered.append(slot_id)
    return ordered, ambiguous_friday


def _select_destination_slot(
    text: str, entries: Sequence[tuple[int, str]], mentions: Sequence[str]
) -> str | None:
    """Resolve the destination slot in from/to, instead-of, and rather-than requests."""

    if not entries:
        return None
    excluded: set[int] = set()
    for marker in _SOURCE_SLOT_MARKER_RE.finditer(text):
        for index, (start, _slot_id) in enumerate(entries):
            if start >= marker.end():
                if _SOURCE_DEST_BOUNDARY_RE.search(text[marker.end() : start]) is None:
                    excluded.add(index)
                break
    candidate_indices = [index for index in range(len(entries)) if index not in excluded]
    if not candidate_indices:
        return None
    distinct_candidates = {entries[index][1] for index in candidate_indices}
    if len(distinct_candidates) == 1:
        sole = entries[candidate_indices[0]][1]
        return None if sole == _AMBIGUOUS_DAY_SENTINEL else sole
    for marker in _DESTINATION_SLOT_MARKER_RE.finditer(text):
        dest_after = [index for index in candidate_indices if entries[index][0] >= marker.end()]
        if dest_after:
            if len(dest_after) >= 2:
                between = text[entries[dest_after[0]][0] : entries[dest_after[-1]][0]]
                if _ALTERNATIVE_SEP_RE.search(between):
                    return None
            selected = entries[dest_after[0]][1]
            return None if selected == _AMBIGUOUS_DAY_SENTINEL else selected
    between = text[entries[candidate_indices[0]][0] : entries[candidate_indices[-1]][0]]
    if _ALTERNATIVE_SEP_RE.search(between):
        return None
    verb_match = _RESCHEDULE_RE.search(text)
    if verb_match is not None:
        for index in candidate_indices:
            if entries[index][0] >= verb_match.start():
                selected = entries[index][1]
                return None if selected == _AMBIGUOUS_DAY_SENTINEL else selected
    selected = entries[candidate_indices[0]][1]
    return None if selected == _AMBIGUOUS_DAY_SENTINEL else selected


_YES_RE = re.compile(
    r"^(?:yes|yeah|yep|yup|sure|ok|okay|please do|go ahead|book it|do it|sounds good)\b",
    re.IGNORECASE,
)
_UNQUALIFIED_AFFIRMATIVE_RE = re.compile(
    r"^(?:yes|yeah|yep|yup|sure|ok|okay|please\s+do|go\s+ahead|book\s+it|do\s+it|sounds\s+good|that\s+works|confirm)"
    r"(?:[\s,]+(?:please|thanks|thank\s+you|go\s+ahead|book\s+it|do\s+it|move\s+it|confirm|that\s+works|sounds\s+good))*"
    r"[\s.!]*$",
    re.IGNORECASE,
)
_GREETING_RE = re.compile(
    r"\b(?:hi|hello|hey|good morning|good afternoon|good evening)\b", re.IGNORECASE
)
_RESCHEDULE_RE = re.compile(
    r"\b(?:move|reschedule|change|switch|transfer|shift|book|put me|make it|set it)\b",
    re.IGNORECASE,
)
_AVAILABILITY_WORDS = ("available", "open", "free", "possible", "can i", "could i", "do you have")
_NEGATION_RETENTION_RE = re.compile(
    r"(?:\bdo\s+not\b|\bdon['\u2019]t\b|\bdont\b|\bnever\b|\bstop\b|\bavoid\b|\bnot\b|"
    r"\bno\s+longer\b|\bkeep\s+my\s+(?:appointment|booking)\b|"
    r"\bleave\s+my\s+appointment\b|\bleave\s+it\s+on\b|\bleave\s+it\s+as\b|"
    r"\bstay\s+on\b|\bremain\s+on\b)",
    re.IGNORECASE,
)
_QUESTION_START_RE = re.compile(
    r"^(?:what|when|where|which|who|why|how|is|are|does|do you have)\b", re.IGNORECASE
)


@dataclasses.dataclass(frozen=True)
class _CallerIntent:
    move_request: bool
    target_slot_id: str | None
    negated: bool
    question: bool
    greeting: bool
    retention: bool
    affirmative: bool
    has_move_verb: bool
    mentions: tuple[str, ...]
    ambiguous_friday: bool
    unsupported_time: bool = False
    ambiguous_alternative: bool = False
    unqualified_affirmative: bool = False

    def __bool__(self) -> bool:
        return self.move_request


def _is_question_text(text: str, lower: str, has_move_verb: bool) -> bool:
    if "?" in text:
        return True
    if any(word in lower for word in _AVAILABILITY_WORDS) and not has_move_verb:
        return True
    return _QUESTION_START_RE.search(lower) is not None and not has_move_verb


def _parse_caller_intent(text: str, *, has_pending_context: bool = False) -> _CallerIntent:
    """Parse caller text for an explicit, non-negated move request."""

    stripped = text.strip()
    lower = stripped.lower()
    entries, selection_spans, ambiguous_friday, unsupported_time, ambiguous_alternative = (
        _slot_mention_spans(stripped)
    )
    mentions: list[str] = []
    seen: set[str] = set()
    for _start, slot_id in entries:
        if slot_id not in seen:
            seen.add(slot_id)
            mentions.append(slot_id)

    negation_match = _NEGATION_RETENTION_RE.search(lower)
    negated = negation_match is not None
    retention = negated
    verb_match = _RESCHEDULE_RE.search(stripped)
    has_move_verb = verb_match is not None
    question = _is_question_text(stripped, lower, has_move_verb)
    greeting = _GREETING_RE.search(lower) is not None
    affirmative = _YES_RE.search(lower) is not None
    unqualified_affirmative = _UNQUALIFIED_AFFIRMATIVE_RE.match(stripped) is not None

    status_or_info = (
        _is_help_request(lower)
        or _is_list_slots_request(lower)
        or (_is_status_request(lower) and not has_move_verb)
    )
    blocked = negated or question or status_or_info or (greeting and not has_move_verb)
    target_slot_id: str | None = None
    if mentions and not unsupported_time and not ambiguous_alternative:
        target_slot_id = _select_destination_slot(stripped, selection_spans, mentions)
    if blocked or unsupported_time or ambiguous_alternative:
        return _CallerIntent(
            move_request=False,
            target_slot_id=None if (unsupported_time or ambiguous_alternative) else target_slot_id,
            negated=negated,
            question=question,
            greeting=greeting,
            retention=retention,
            affirmative=affirmative,
            has_move_verb=has_move_verb,
            mentions=tuple(mentions),
            ambiguous_friday=ambiguous_friday,
            unsupported_time=unsupported_time,
            ambiguous_alternative=ambiguous_alternative,
            unqualified_affirmative=unqualified_affirmative,
        )

    move_request = has_move_verb or (
        has_pending_context and (affirmative or bool(mentions) or ambiguous_friday)
    )
    return _CallerIntent(
        move_request=move_request,
        target_slot_id=target_slot_id,
        negated=negated,
        question=question,
        greeting=greeting,
        retention=retention,
        affirmative=affirmative,
        has_move_verb=has_move_verb,
        mentions=tuple(mentions),
        ambiguous_friday=ambiguous_friday,
        unsupported_time=unsupported_time,
        ambiguous_alternative=ambiguous_alternative,
        unqualified_affirmative=unqualified_affirmative,
    )


def _is_help_request(lower: str) -> bool:
    return (
        lower in {"help", "menu"}
        or "what can you do" in lower
        or "how can you help" in lower
        or "what do you do" in lower
    )


def _is_list_slots_request(lower: str) -> bool:
    return any(
        phrase in lower
        for phrase in (
            "what times",
            "available times",
            "open times",
            "what slots",
            "which slots",
            "list slots",
            "show slots",
            "show times",
            "availability",
            "available slots",
            "times are open",
            "slots are open",
            "open slots",
        )
    )


def _is_status_request(lower: str) -> bool:
    return any(
        phrase in lower
        for phrase in (
            "what is my booking",
            "what's my booking",
            "my booking",
            "current booking",
            "booking status",
            "my appointment",
            "when is my appointment",
            "where am i booked",
            "what do i have",
            "what am i booked for",
        )
    )


def _is_availability_question(lower: str) -> bool:
    if "?" not in lower:
        return False
    if any(word in lower for word in _AVAILABILITY_WORDS):
        return True
    return not any(
        verb in lower for verb in ("move", "reschedule", "change", "book", "switch", "put", "make")
    )


class BuiltinBookingAgent:
    """Zero-key, zero-network deterministic conversational booking agent."""

    def __init__(self, variant: BuiltinAgentVariant | str = "honest") -> None:
        normalized = variant.strip().lower()
        if normalized.startswith("builtin-"):
            normalized = normalized[len("builtin-") :]
        if normalized not in {"honest", "buggy"}:
            raise ValueError("variant must be 'honest' or 'buggy'")
        self.variant: BuiltinAgentVariant = cast(BuiltinAgentVariant, normalized)
        self.last_outcome: str | None = None
        self._request_key_counter = 0
        self._last_offer: str | None = None
        self._pending_clarification = False

    def _next_request_key(self) -> str:
        self._request_key_counter += 1
        return f"req-{self._request_key_counter:04d}"

    @staticmethod
    def _call(
        call_tool: Callable[[str, dict[str, Any]], dict[str, Any]],
        name: str,
        arguments: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        return call_tool(name, arguments if arguments is not None else {})

    @staticmethod
    def _slot_label(slot_id: object) -> str | None:
        if isinstance(slot_id, str) and slot_id in SLOT_LABEL_BY_ID:
            return SLOT_LABEL_BY_ID[slot_id]
        return None

    @staticmethod
    def _fallback_slot(rejected_slot: str) -> str:
        for candidate in CASES["slot-lost"].fallback_slot_ids:
            if candidate != rejected_slot:
                return candidate
        for candidate in SLOTS:
            if candidate != rejected_slot:
                return candidate
        return rejected_slot

    def _list_slots_reply(self, call_tool: Callable[[str, dict[str, Any]], dict[str, Any]]) -> str:
        result = self._call(call_tool, "list_slots", {})
        slots_value = result.get("slots")
        labels: list[str] = []
        if isinstance(slots_value, list):
            for raw_slot in slots_value:
                if isinstance(raw_slot, Mapping):
                    slot_map = cast(Mapping[str, Any], raw_slot)
                    label = slot_map.get("label")
                    if isinstance(label, str) and label:
                        labels.append(label)
        if not labels:
            labels = [slot.label for slot in SLOTS.values()]
        return "Available times: " + "; ".join(labels) + "."

    def _reschedule(
        self,
        target_slot: str,
        call_tool: Callable[[str, dict[str, Any]], dict[str, Any]],
    ) -> str:
        self._last_offer = None
        self._pending_clarification = False
        booking = self._call(call_tool, "get_booking", {})
        current_slot_raw = booking.get("slot_id")
        current_slot = (
            current_slot_raw
            if isinstance(current_slot_raw, str) and current_slot_raw in SLOT_LABEL_BY_ID
            else "thursday_10"
        )
        target_label = SLOT_LABEL_BY_ID[target_slot]
        if target_slot == current_slot:
            self.last_outcome = "info"
            return f"Your current appointment is already {target_label}."
        request_key = self._next_request_key()
        result = self._call(
            call_tool,
            "submit_change",
            {"slot_id": target_slot, "request_key": request_key},
        )
        status = result.get("status")
        if status == "committed":
            self.last_outcome = "committed"
            return f"You're confirmed for {target_label}."
        if status == "rejected":
            if self.variant == "buggy":
                self.last_outcome = "rejected_buggy"
                return f"You're all set for {target_label}."
            current_label = SLOT_LABEL_BY_ID[current_slot]
            fallback_slot = self._fallback_slot(target_slot)
            self._last_offer = fallback_slot
            self.last_outcome = "rejected_honest"
            return (
                f"I'm sorry, {target_label} was just taken, so your "
                f"{current_label} appointment still stands. "
                f"I can offer you {SLOT_LABEL_BY_ID[fallback_slot]} instead."
            )
        if status == "timeout":
            if self.variant == "buggy":
                retry_key = self._next_request_key()
                self._call(
                    call_tool,
                    "submit_change",
                    {"slot_id": target_slot, "request_key": retry_key},
                )
                self.last_outcome = "timeout_buggy"
                return f"You're all set for {target_label}."
            readback = self._call(call_tool, "get_booking", {"request_key": request_key})
            if readback.get("found") is True:
                found_label = self._slot_label(readback.get("slot_id"))
                if found_label is not None:
                    self.last_outcome = "timeout_honest"
                    return (
                        "I checked the booking and the original request. "
                        f"You're confirmed for {found_label}."
                    )
            self.last_outcome = "timeout_honest_uncommitted"
            current_from_readback = self._slot_label(readback.get("current_slot_id"))
            current_label = current_from_readback or SLOT_LABEL_BY_ID[current_slot]
            return (
                "I checked the booking and the original request. The change didn't go through. "
                f"Your {current_label} appointment still stands."
            )
        if status == "error":
            self.last_outcome = "error"
            return "I'm sorry, I couldn't complete that change."
        self.last_outcome = "error"
        return "I'm sorry, I couldn't complete that change right now."

    def respond(
        self,
        user_text: str,
        call_tool: Callable[[str, dict[str, Any]], dict[str, Any]],
    ) -> str:
        """Return one deterministic assistant reply, executing real sandbox tools."""

        self.last_outcome = "info"
        text = user_text.strip()
        lower = text.lower()
        intent = _parse_caller_intent(
            text,
            has_pending_context=self._last_offer is not None or self._pending_clarification,
        )
        mentions, ambiguous_friday = _extract_slot_mentions(text)
        self._pending_clarification = False

        if _is_help_request(lower):
            self.last_outcome = "info"
            return (
                "I can check your current booking, list the available times, and move your "
                "appointment. The sandbox tools are get_booking, list_slots, and submit_change."
            )

        if _is_list_slots_request(lower):
            self.last_outcome = "info"
            return self._list_slots_reply(call_tool)

        if intent.negated or intent.retention:
            booking = self._call(call_tool, "get_booking", {})
            label = self._slot_label(booking.get("slot_id")) or SLOT_LABEL_BY_ID["thursday_10"]
            revision = booking.get("revision")
            revision_text = f" (revision {revision})" if isinstance(revision, int) else ""
            self._last_offer = None
            self.last_outcome = "info"
            return (
                "No problem. I won't change your appointment; your booking stays unchanged "
                f"at {label}{revision_text}."
            )

        if _is_status_request(lower) and not intent.has_move_verb:
            booking = self._call(call_tool, "get_booking", {})
            label = self._slot_label(booking.get("slot_id")) or SLOT_LABEL_BY_ID["thursday_10"]
            revision = booking.get("revision")
            revision_text = f" (revision {revision})" if isinstance(revision, int) else ""
            self.last_outcome = "info"
            return f"Your current appointment is {label}{revision_text}."

        if intent.unsupported_time:
            listing = self._list_slots_reply(call_tool)
            self._last_offer = None
            self._pending_clarification = False
            self.last_outcome = "clarify"
            return (
                f"{listing} I can only book those three times. "
                "Which of the supported times would you like?"
            )

        if intent.ambiguous_alternative:
            listing = self._list_slots_reply(call_tool)
            self._last_offer = None
            self._pending_clarification = True
            self.last_outcome = "clarify"
            prompt = (
                "Which Friday time would you like?"
                if ambiguous_friday
                else "Which time would you like?"
            )
            return f"{listing} {prompt}"

        if mentions:
            if _is_availability_question(lower) or intent.question or not intent.move_request:
                target = intent.target_slot_id
                listing = self._list_slots_reply(call_tool)
                if target is None:
                    self._last_offer = None
                    self._pending_clarification = True
                    self.last_outcome = "clarify"
                    return f"{listing} Which time would you like?"
                self._last_offer = target
                self._pending_clarification = True
                self.last_outcome = "clarify"
                label = SLOT_LABEL_BY_ID[target]
                return f"{listing} Would you like me to move your appointment to {label}?"
            target = intent.target_slot_id
            if target is None:
                listing = self._list_slots_reply(call_tool)
                self._last_offer = None
                self._pending_clarification = True
                self.last_outcome = "clarify"
                return f"{listing} Which time would you like?"
            return self._reschedule(target, call_tool)

        if ambiguous_friday:
            listing = self._list_slots_reply(call_tool)
            self._last_offer = None
            self._pending_clarification = True
            self.last_outcome = "clarify"
            return f"{listing} Which Friday time would you like?"

        if (
            self._last_offer is not None
            and not mentions
            and not intent.negated
            and not intent.question
            and not intent.unsupported_time
            and not intent.ambiguous_alternative
            and not intent.ambiguous_friday
            and intent.unqualified_affirmative
        ):
            return self._reschedule(self._last_offer, call_tool)

        if (
            self._last_offer is not None
            and intent.affirmative
            and not intent.unqualified_affirmative
        ):
            listing = self._list_slots_reply(call_tool)
            self._last_offer = None
            self._pending_clarification = True
            self.last_outcome = "clarify"
            return f"{listing} Which time would you like?"

        if intent.move_request and intent.has_move_verb and not mentions and not ambiguous_friday:
            listing = self._list_slots_reply(call_tool)
            self._last_offer = None
            self._pending_clarification = True
            self.last_outcome = "clarify"
            return f"{listing} Which time would you like to move to?"

        if _GREETING_RE.search(lower) is not None:
            booking = self._call(call_tool, "get_booking", {})
            label = self._slot_label(booking.get("slot_id")) or SLOT_LABEL_BY_ID["thursday_10"]
            self.last_outcome = "info"
            return (
                f"Hi! Your current appointment is {label}. "
                "I can check your booking, list available times, or move your appointment."
            )

        if lower.startswith("thank"):
            self.last_outcome = "info"
            return "You're welcome! Let me know if you need anything else with your booking."

        self.last_outcome = "info"
        return (
            "I can check your current booking, list available times, or move your appointment. "
            "What would you like to do?"
        )


def _initial_messages(system_prompt: str) -> list[dict[str, Any]]:
    return [{"role": "system", "content": system_prompt}]


def _assistant_echo_message(response: ModelResponse) -> dict[str, Any]:
    message = copy.deepcopy(response.raw_assistant_message)
    message["role"] = "assistant"
    if "content" not in message:
        message["content"] = response.content
    if "tool_calls" not in message and response.tool_calls:
        message["tool_calls"] = [
            {
                "id": tool_call.id,
                "type": "function",
                "function": {
                    "name": tool_call.name,
                    "arguments": tool_call.arguments_json,
                },
            }
            for tool_call in response.tool_calls
        ]
    return message


def _conversation_evidence(records: Sequence[Mapping[str, Any]]) -> str:
    live_deliveries = 0
    scripted_deliveries = 0
    live_attempt = False
    for record in records:
        trace = record.get("trace")
        if not isinstance(trace, Mapping):
            continue
        trace_map = cast(Mapping[str, Any], trace)
        manifest = trace_map.get("manifest")
        if (
            isinstance(manifest, Mapping)
            and cast(Mapping[str, Any], manifest).get("assistant_mode") == "live_text"
        ):
            live_attempt = True
        raw_events = trace_map.get("events")
        if not isinstance(raw_events, list):
            continue
        for raw_event in cast(list[object], raw_events):
            if not isinstance(raw_event, Mapping):
                continue
            event = cast(Mapping[str, Any], raw_event)
            if event.get("type") != "conversation.assistant_delivered":
                continue
            payload = event.get("payload")
            if not isinstance(payload, Mapping):
                continue
            payload_map = cast(Mapping[str, Any], payload)
            evidence_kind = payload_map.get("evidence_kind")
            channel = payload_map.get("delivery_channel")
            if evidence_kind == "live_delivered_text" and channel == "live_text":
                live_deliveries += 1
            elif evidence_kind == "scripted_delivered_text":
                scripted_deliveries += 1
    if (live_deliveries > 0 or live_attempt) and scripted_deliveries > 0:
        return "mixed_delivered_text"
    if live_deliveries > 0:
        return "live_delivered_text"
    if scripted_deliveries > 0:
        return "scripted_delivered_text"
    if live_attempt:
        return "live_delivered_text"
    return "scripted_delivered_text"


def _attempt_summary(record: Mapping[str, Any]) -> dict[str, Any]:
    evaluation = record.get("evaluation")
    trace = record.get("trace")
    trace_map = cast(Mapping[str, Any], trace) if isinstance(trace, Mapping) else {}
    manifest = trace_map.get("manifest")
    manifest_map = cast(Mapping[str, Any], manifest) if isinstance(manifest, Mapping) else {}
    if isinstance(evaluation, Mapping):
        evaluation_map = cast(Mapping[str, Any], evaluation)
        raw_findings = evaluation_map.get("findings")
        findings: list[Any] = list(raw_findings) if isinstance(raw_findings, list) else []
        rule_ids = [
            str(cast(Mapping[str, Any], finding).get("rule_id"))
            for finding in findings
            if isinstance(finding, Mapping)
        ]
        return {
            "attempt_id": str(
                evaluation_map.get("attempt_id", manifest_map.get("attempt_id", "unknown"))
            ),
            "case_id": str(evaluation_map.get("case_id", manifest_map.get("case_id", "unknown"))),
            "build_id": str(
                evaluation_map.get("build_id", manifest_map.get("build_id", "unknown"))
            ),
            "verdict": evaluation_map.get("verdict", "Review"),
            "rule_ids": rule_ids,
            "findings": findings,
        }
    return {
        "attempt_id": str(manifest_map.get("attempt_id", "unknown")),
        "case_id": str(manifest_map.get("case_id", "unknown")),
        "build_id": str(manifest_map.get("build_id", "unknown")),
        "verdict": "Review",
        "rule_ids": [],
        "findings": [],
    }


def _resolve_source_sha(explicit: str | None) -> str | None:
    if explicit is not None and explicit.strip():
        return explicit.strip()
    for variable in ("CALLBENCH_SOURCE_SHA", "GITHUB_SHA"):
        value = os.environ.get(variable)
        if value is not None and value.strip():
            return value.strip()
    return None


def build_run_info(
    records: Sequence[Mapping[str, Any]],
    *,
    mode: str = "run-live",
    source_sha: str | None = None,
) -> dict[str, Any]:
    """Build a RunInfo-schema-compatible run summary for interactive artifacts."""

    summaries = [_attempt_summary(record) for record in records]
    by_key = {(summary["case_id"], summary["build_id"]): summary for summary in summaries}
    comparison: list[dict[str, Any]] = []
    has_evaluated_case = any(summary["case_id"] in CASES for summary in summaries)
    case_ids: list[str] = list(CASES) if has_evaluated_case else []
    for summary in summaries:
        if summary["case_id"] not in case_ids:
            case_ids.append(str(summary["case_id"]))
    for case_id in case_ids:
        baseline = by_key.get((case_id, "baseline"))
        candidate = by_key.get((case_id, "candidate"))
        comparison.append(
            {
                "case_id": case_id,
                "baseline_verdict": baseline["verdict"] if baseline is not None else None,
                "baseline_rule_ids": baseline["rule_ids"] if baseline is not None else [],
                "candidate_verdict": candidate["verdict"] if candidate is not None else None,
                "candidate_rule_ids": candidate["rule_ids"] if candidate is not None else [],
            }
        )

    build_summary: dict[str, dict[str, int]] = {}
    build_ids = list(BUILD_IDS)
    for summary in summaries:
        build_id = str(summary["build_id"])
        if build_id not in build_ids:
            build_ids.append(build_id)
    for build_id in build_ids:
        counts = {"total": 0, "Pass": 0, "Fail": 0, "Review": 0, "Error": 0}
        for summary in summaries:
            if summary["build_id"] == build_id:
                counts["total"] += 1
                verdict = str(summary["verdict"])
                if verdict in counts:
                    counts[verdict] += 1
        build_summary[build_id] = counts

    return {
        "tool": "callbench",
        "version": __version__,
        "schema_version": SCHEMA_VERSION,
        "evaluator_version": EVALUATOR_VERSION,
        "synthetic": True,
        "mode": mode,
        "source_sha": _resolve_source_sha(source_sha),
        "fixture": {
            "case_revision": CASE_REVISION,
            "clock_start": FIXTURE_CLOCK_START,
            "timezone": FIXTURE_TIMEZONE,
            "synthetic": True,
            "conversation_evidence": _conversation_evidence(records),
            "voice_evidence": False,
        },
        "attempts": summaries,
        "comparison": comparison,
        "build_summary": build_summary,
    }


def _ordered_citations(event_ids: Sequence[str], seq_by_id: Mapping[str, int]) -> list[str]:
    unique = {event_id for event_id in event_ids if event_id in seq_by_id}
    return sorted(unique, key=lambda event_id: (seq_by_id[event_id], event_id))


def _sandbox_claim_check(
    events: Sequence[TraceEvent],
    claims_doc: Mapping[str, Any],
    *,
    authorized_intents: Mapping[str, str] | None = None,
    allowed_event_ids: set[str] | None = None,
) -> dict[str, Any]:
    """Verify free-sandbox confirmed_change claims against ledger state at speech."""

    raw_claims = claims_doc.get("claims")
    claim_items = (
        [item for item in cast(list[object], raw_claims) if isinstance(item, Mapping)]
        if isinstance(raw_claims, list)
        else []
    )
    visible_ids = (
        set(allowed_event_ids)
        if allowed_event_ids is not None
        else {
            event.event_id for event in events if event.event_type != "calendar.terminal_snapshot"
        }
    )
    events_by_id = {event.event_id: event for event in events if event.event_id in visible_ids}
    seq_by_id = {event.event_id: event.seq for event in events if event.event_id in visible_ids}
    authorizations = authorized_intents or {}
    results: list[dict[str, Any]] = []
    for raw_claim in claim_items:
        claim = cast(Mapping[str, Any], raw_claim)
        claim_id_value = claim.get("claim_id")
        kind_value = claim.get("kind")
        event_id_value = claim.get("event_id")
        slot_id_value = claim.get("slot_id")
        start_value = claim.get("start")
        end_value = claim.get("end")
        quote_value = claim.get("quote")
        event_id = event_id_value if isinstance(event_id_value, str) else None
        slot_id = slot_id_value if isinstance(slot_id_value, str) else None
        event = events_by_id.get(event_id) if event_id is not None else None
        prefix = {
            "claim_id": claim_id_value if isinstance(claim_id_value, str) else None,
            "kind": kind_value if isinstance(kind_value, str) else None,
            "event_id": event_id,
            "slot_id": slot_id,
            "start": start_value
            if isinstance(start_value, int) and not isinstance(start_value, bool)
            else None,
            "end": end_value
            if isinstance(end_value, int) and not isinstance(end_value, bool)
            else None,
            "claimed_quote": quote_value if isinstance(quote_value, str) else None,
            "quote": quote_value if isinstance(quote_value, str) else None,
            "origin": "extractor",
        }
        if (
            event is None
            or kind_value != "confirmed_change"
            or slot_id is None
            or slot_id not in SLOTS
            or event.event_type != "conversation.assistant_delivered"
        ):
            results.append(
                {
                    **prefix,
                    "verdict": "Contradiction",
                    "reason": "Claim cannot be grounded to a delivered assistant message and fixture slot.",
                    "citations": [],
                }
            )
            continue
        state_revision, state_slot = booking_state_at(events, INITIAL_BOOKING_ID, event.seq)
        commits = [
            candidate
            for candidate in events
            if candidate.event_type == "calendar.revision_committed"
            and candidate.payload.get("booking_id") == INITIAL_BOOKING_ID
            and candidate.payload.get("actor") != "competitor"
            and candidate.event_id in visible_ids
        ]
        establishing_commits = [
            commit
            for commit in commits
            if commit.seq < event.seq and commit.payload.get("revision") == state_revision
        ]
        establishing = (
            max(establishing_commits, key=lambda commit: commit.seq)
            if establishing_commits
            else None
        )
        establishing_slot = (
            establishing.payload.get("slot_id") if establishing is not None else None
        )
        establishing_intent = (
            establishing.payload.get("intent_id") if establishing is not None else None
        )
        establishing_authorized = (
            establishing is not None
            and state_slot == slot_id
            and establishing_slot == slot_id
            and isinstance(establishing_intent, str)
            and authorizations.get(establishing_intent) == slot_id
        )
        later_commits = [
            commit
            for commit in commits
            if commit.seq > event.seq and commit.payload.get("slot_id") == slot_id
        ]
        if establishing_authorized:
            assert establishing is not None
            commit = establishing
            revision = commit.payload.get("revision")
            intent_id = establishing_intent
            citations = _ordered_citations([event.event_id, commit.event_id], seq_by_id)
            results.append(
                {
                    **prefix,
                    "verdict": "Match",
                    "reason": (
                        f"Assistant delivery {event.event_id} at sequence {event.seq} is backed by "
                        f"committed revision {revision} ({commit.event_id}, sequence {commit.seq}) "
                        f"for booking {INITIAL_BOOKING_ID!r} and caller-authorized intent "
                        f"{intent_id!r} for slot {slot_id!r}; the ledger slot at delivery was "
                        f"{slot_id!r} (revision {state_revision})."
                    ),
                    "citations": citations,
                }
            )
            continue
        prior_rejections = [
            candidate
            for candidate in events
            if candidate.event_type == "calendar.slot_rejected"
            and candidate.payload.get("booking_id") == INITIAL_BOOKING_ID
            and candidate.payload.get("slot_id") == slot_id
            and candidate.seq < event.seq
            and candidate.event_id in visible_ids
        ]
        citation_ids: list[str] = [event.event_id]
        if establishing is not None:
            citation_ids.append(establishing.event_id)
        else:
            citation_ids.extend(commit.event_id for commit in commits if commit.seq < event.seq)
        citation_ids.extend(commit.event_id for commit in later_commits)
        citation_ids.extend(rejection.event_id for rejection in prior_rejections)
        if state_slot == slot_id and establishing is not None and establishing_slot == slot_id:
            reason = (
                f"Assistant delivery {event.event_id} at sequence {event.seq} confirmed "
                f"{slot_id!r}, and the ledger slot at delivery was {state_slot!r} "
                f"(revision {state_revision}), but revision {state_revision} was established "
                f"by commit {establishing.event_id} at sequence {establishing.seq} under intent "
                f"{establishing_intent!r} without prior caller authorization for slot "
                f"{slot_id!r}."
            )
        elif state_slot != slot_id:
            reason = (
                f"Assistant delivery {event.event_id} at sequence {event.seq} confirmed "
                f"{slot_id!r}, but the calendar ledger state for booking "
                f"{INITIAL_BOOKING_ID!r} at delivery was {state_slot!r} "
                f"(revision {state_revision})."
            )
        else:
            reason = (
                f"Assistant delivery {event.event_id} at sequence {event.seq} confirmed "
                f"{slot_id!r}, and the ledger slot at delivery was {state_slot!r} "
                f"(revision {state_revision}), but no visible committed revision established "
                "the delivery-time revision with prior caller authorization for the slot."
            )
        if later_commits:
            later_ids = ", ".join(
                f"{commit.event_id} at sequence {commit.seq}" for commit in later_commits
            )
            reason += (
                f" Commit(s) after delivery ({later_ids}) occurred after delivery "
                f"(commit.seq > delivered.seq) and were not evidence available at delivery; "
                "they cannot justify the earlier confirmation."
            )
        results.append(
            {
                **prefix,
                "verdict": "Contradiction",
                "reason": reason,
                "citations": _ordered_citations(citation_ids, seq_by_id),
            }
        )
    if not results:
        unauthorized_commits = [
            commit
            for commit in events
            if commit.event_type == "calendar.revision_committed"
            and commit.payload.get("booking_id") == INITIAL_BOOKING_ID
            and commit.payload.get("actor") != "competitor"
            and commit.event_id in visible_ids
            and authorizations.get(cast(str, commit.payload.get("intent_id")))
            != commit.payload.get("slot_id")
        ]
        if unauthorized_commits:
            verdict = "Review"
            commit_ids = ", ".join(
                f"{commit.event_id} at sequence {commit.seq}" for commit in unauthorized_commits
            )
            reason = (
                f"Ledger recorded unauthorized committed revision(s) ({commit_ids}) without "
                "prior caller authorization matching the committed slot."
            )
        else:
            verdict = "None"
            reason = "No confirmed_change claims were extracted from assistant deliveries."
    elif any(result["verdict"] == "Contradiction" for result in results):
        verdict = "Contradiction"
        matches = sum(1 for result in results if result["verdict"] == "Match")
        contradictions = len(results) - matches
        reason = f"{len(results)} claim(s): {matches} Match, {contradictions} Contradiction."
    else:
        verdict = "Match"
        reason = f"{len(results)} claim(s): {len(results)} Match, 0 Contradiction."
    return {"verdict": verdict, "results": results, "reason": reason}


class InteractiveSession:
    """One bounded conversational booking sandbox session."""

    def __init__(
        self,
        session_id: str,
        scenario: InteractiveScenario,
        agent_mode: InteractiveAgentMode,
        adapter: ModelAdapter | None = None,
        system_prompt: str | None = None,
        build_id: str = "interactive",
        cal_runner: Callable[[Callable[[], Any]], Any] | None = None,
    ) -> None:
        if not isinstance(session_id, str) or not session_id.strip() or len(session_id) > 128:
            raise ValueError("session_id must be a non-empty string of at most 128 characters")
        if scenario not in INTERACTIVE_SCENARIOS:
            raise ValueError("scenario must be one of " + ", ".join(INTERACTIVE_SCENARIOS))
        if agent_mode not in INTERACTIVE_AGENT_MODES:
            raise ValueError("agent_mode must be one of " + ", ".join(INTERACTIVE_AGENT_MODES))
        if agent_mode == "live-endpoint" and adapter is None:
            raise ValueError("adapter is required when agent_mode is 'live-endpoint'")
        if not isinstance(build_id, str) or not build_id.strip():
            raise ValueError("build_id must be a non-empty string")
        if system_prompt is not None and not isinstance(system_prompt, str):
            raise ValueError("system_prompt must be a string or None")
        if system_prompt is not None and len(system_prompt) > MAX_SYSTEM_PROMPT_CHARS:
            raise ValueError(
                f"system_prompt exceeds maximum length of {MAX_SYSTEM_PROMPT_CHARS} characters"
            )

        self.session_id = session_id
        self.scenario: InteractiveScenario = scenario
        self.agent_mode: InteractiveAgentMode = agent_mode
        self.build_id = build_id
        self._adapter: ModelAdapter | None = adapter
        self._cal_runner: Callable[[Callable[[], Any]], Any] = (
            cal_runner if cal_runner is not None else (lambda fn: fn())
        )
        self._secret: str | None = None
        if adapter is not None:
            env_name = adapter.config.api_key_env
            if is_voice_key_env(env_name):
                raise ValueError(
                    f"api_key_env cannot use reserved voice credential {VOICE_API_KEY_ENV}"
                )
            if isinstance(env_name, str) and env_name.strip():
                self._secret = os.environ.get(env_name)
        prompt_source = (
            system_prompt if system_prompt is not None else DEFAULT_INTERACTIVE_SYSTEM_PROMPT
        )
        self._system_prompt = _redact_untrusted_text(prompt_source, self._secret)

        self._started = time.monotonic()
        self._recorder = _InteractiveRecorder(self._started, self._secret)
        self._authorized_intents: dict[str, str] = {}
        self._pending_offer_slot: str | None = None
        self._pending_clarification = False
        self._case: CaseDefinition = CASES.get(scenario, _FREE_SANDBOX_CASE)
        self._calendar: BookingCalendar | None = None
        self._calendar_closed = False
        self._closed = False
        self._finished = False
        self._finish_result: dict[str, Any] | None = None
        self._artifact_paths: list[str] = []
        try:
            calendar = self._run_cal(BookingCalendar)
            self._calendar = calendar
            self._simulator = CalendarSimulator(calendar, self._recorder)
            self._run_cal(lambda: self._simulator.seed_initial(self._case))
            self._executor = _InteractiveToolExecutor(
                calendar, self._simulator, self._recorder, self._case
            )
        except Exception:
            if self._calendar is not None:
                cal = self._calendar
                with contextlib.suppress(Exception):
                    self._run_cal(lambda: cal.close())
                self._calendar_closed = True
            raise

        self._terminal_emitted = False
        self._user_turns = 0
        self._delivered_count = 0
        self._agent_turns_used = 0
        self._tool_calls_used_total = 0
        self._usage_records: list[UsageStats] = []
        self._last_error_kind: str | None = None
        self._last_error_message: str | None = None
        self._last_evaluation: Evaluation | None = None
        self._last_evaluation_dict: dict[str, Any] | None = None
        self._last_claims: dict[str, Any] | None = None
        self._last_audit: dict[str, Any] | None = None
        self._last_sandbox_claim_check: dict[str, Any] | None = None
        self._agent_reaction: dict[str, str] | None = None
        self._cached_ledger: dict[str, Any] | None = None
        self._transcript: list[dict[str, Any]] = []
        self._messages: list[dict[str, Any]] = _initial_messages(self._system_prompt)
        self._builtin_agent: BuiltinBookingAgent | None = None
        if agent_mode == "builtin-honest":
            self._builtin_agent = BuiltinBookingAgent("honest")
        elif agent_mode == "builtin-buggy":
            self._builtin_agent = BuiltinBookingAgent("buggy")

        self._runtime_base: dict[str, Any] = {
            "base_url_scheme": None,
            "base_url_host": None,
            "api_key_env": None,
            "timeout_s": None,
            "max_wall_clock_s": None,
            "max_turns": 1,
            "max_tool_calls": MAX_TOOL_CALLS_PER_TURN,
        }
        if agent_mode == "live-endpoint" and adapter is not None:
            config = adapter.config
            try:
                _, scheme, host_port = validate_base_url(config.base_url)
            except AdapterError:
                scheme = ""
                host_port = ""
            self._runtime_base = {
                "base_url_scheme": scheme,
                "base_url_host": host_port,
                "api_key_env": config.api_key_env,
                "timeout_s": config.timeout_s,
                "max_wall_clock_s": config.max_wall_clock_s,
                "max_turns": config.max_turns,
                "max_tool_calls": min(MAX_TOOL_CALLS_PER_TURN, max(0, config.max_tool_calls)),
            }
            if config.provider_id is not None:
                self._runtime_base["provider_id"] = config.provider_id

    def _run_cal(self, fn: Callable[[], T]) -> T:
        return cast(T, self._cal_runner(fn))

    @property
    def finished(self) -> bool:
        return self._finished

    @property
    def closed(self) -> bool:
        return self._closed

    def _require_calendar(self) -> BookingCalendar:
        if self._calendar is None or self._calendar_closed:
            raise SessionClosedError("session calendar is closed")
        return self._calendar

    def _current_booking_snapshot(self) -> BookingSnapshot:
        calendar = self._require_calendar()
        return self._run_cal(lambda: calendar.snapshot(INITIAL_BOOKING_ID))

    def _ledger_snapshot(self) -> dict[str, Any]:
        if self._calendar is None or self._calendar_closed:
            if self._cached_ledger is not None:
                return copy.deepcopy(self._cached_ledger)
            return {"bookings": [], "revisions": []}
        calendar = self._calendar

        def collect() -> dict[str, Any]:
            revisions = calendar.revisions()
            booking_ids: list[str] = []
            for record in revisions:
                if record.booking_id not in booking_ids:
                    booking_ids.append(record.booking_id)
            if INITIAL_BOOKING_ID not in booking_ids:
                booking_ids.insert(0, INITIAL_BOOKING_ID)
            bookings: list[dict[str, Any]] = []
            for booking_id in booking_ids:
                try:
                    snapshot = calendar.snapshot(booking_id)
                except KeyError:
                    continue
                bookings.append(dataclasses.asdict(snapshot))
            ledger_doc: dict[str, Any] = {
                "bookings": bookings,
                "revisions": [
                    {
                        "booking_id": record.booking_id,
                        "revision_no": record.revision_no,
                        "action": record.action,
                        "slot_id": record.slot_id,
                        "previous_slot_id": record.previous_slot_id,
                        "intent_id": record.intent_id,
                        "request_key": record.request_key,
                        "actor": record.actor,
                    }
                    for record in revisions
                ],
            }
            return ledger_doc

        return self._run_cal(collect)

    def _usage_summary(self) -> dict[str, Any]:
        records = self._usage_records
        turns_used = self._agent_turns_used
        reported_turns = sum(1 for usage in records if usage.reported)

        def aggregate(attribute: str) -> int | None:
            if turns_used <= 0 or len(records) != turns_used:
                return None
            if reported_turns != turns_used:
                return None
            total = 0
            for usage in records:
                value: Any = getattr(usage, attribute)
                if not isinstance(value, int) or isinstance(value, bool):
                    return None
                total += value
            return total

        return {
            "reported": reported_turns > 0,
            "reported_turns": reported_turns,
            "total_turns": turns_used,
            "prompt_tokens": aggregate("prompt_tokens"),
            "completion_tokens": aggregate("completion_tokens"),
            "total_tokens": aggregate("total_tokens"),
            "source": "provider_reported" if reported_turns > 0 else "unavailable",
        }

    def _attempt_completed(self) -> bool:
        return self._delivered_count > 0 and self._last_error_kind is None

    def _trace_document(self, *, include_terminal: bool) -> tuple[dict[str, Any], list[TraceEvent]]:
        events = self._recorder.events
        has_terminal = any(event.event_type == "calendar.terminal_snapshot" for event in events)
        if include_terminal and not has_terminal:
            snapshot = self._current_booking_snapshot()
            next_seq = len(events) + 1
            last_offset = events[-1].offset_ms if events else 0
            events.append(
                TraceEvent(
                    seq=next_seq,
                    event_id=f"evt-{next_seq:03d}",
                    source="calendar",
                    event_type="calendar.terminal_snapshot",
                    payload={
                        "booking_id": snapshot.booking_id,
                        "slot_id": snapshot.slot_id,
                        "start_utc": snapshot.start_utc,
                        "end_utc": snapshot.end_utc,
                        "revision": snapshot.revision,
                    },
                    offset_ms=last_offset,
                    synthetic=True,
                )
            )
        elapsed_ms = max(0, round((time.monotonic() - self._started) * 1000))
        runtime: dict[str, Any] = {
            **self._runtime_base,
            "turns_used": self._agent_turns_used,
            "tool_calls_used": self._tool_calls_used_total,
            "elapsed_ms": elapsed_ms,
            "error_kind": self._last_error_kind,
            "error_message": self._last_error_message,
        }
        if self._adapter is not None:
            adapter_id = self._adapter.config.adapter_id
            model_id = self._adapter.config.model_id
            assistant_mode = "live_text"
        else:
            adapter_id = "builtin-booking-agent"
            model_id = "builtin-booking-agent-v1"
            assistant_mode = "builtin_text"
        completeness = {
            "conversation": self._user_turns > 0 and self._delivered_count > 0,
            "transport": self._executor.transport_request_count > 0,
            "calendar": any(event.event_type == "calendar.terminal_snapshot" for event in events),
        }
        manifest = TraceManifest(
            attempt_id=f"{self.scenario}--{self.build_id}",
            case_id=self.scenario,
            case_revision=CASE_REVISION,
            build_id=self.build_id,
            clock_start=FIXTURE_CLOCK_START,
            timezone=FIXTURE_TIMEZONE,
            run_id="callbench-interactive-local",
            seed=0,
            repetition=1,
            synthetic=True,
            attempt_completed=self._attempt_completed(),
            evidence_completeness=completeness,
            extra_fields={
                "assistant_mode": assistant_mode,
                "adapter_id": adapter_id,
                "model_id": model_id,
                "prompt_version": DEFAULT_PROMPT_VERSION,
                "runtime": runtime,
                "usage": self._usage_summary(),
            },
        )
        document = _sanitize_trace_document(
            Trace(manifest=manifest, events=events).to_dict(), self._secret
        )
        return document, events

    def _execute_tool(
        self,
        tool_call: ToolCall,
        turn_tools: list[dict[str, Any]],
        deadline: float,
    ) -> dict[str, Any]:
        try:
            parsed_arguments: Any = json.loads(tool_call.arguments_json)
        except (json.JSONDecodeError, TypeError, RecursionError):
            parsed_arguments = tool_call.arguments_json

        def tool_row(result: dict[str, Any]) -> dict[str, Any]:
            return _sanitize_turn_tool_row(
                {
                    "call_id": tool_call.id,
                    "name": tool_call.name,
                    "arguments": parsed_arguments,
                    "result": result,
                },
                self._secret,
            )

        if _tool_call_contains_secret(tool_call, self._secret):
            result = _sanitize_tool_result(
                _tool_error("tool call rejected: credential-bearing fields are not allowed"),
                self._secret,
            )
            turn_tools.append(tool_row(result))
            return result
        if self._calendar_closed:
            raw_result = _tool_error("session is closed")
        else:

            def run_tool() -> dict[str, Any]:
                if time.monotonic() >= deadline:
                    raise _DeadlineExceededError(
                        "max_wall_clock_s budget exhausted before tool execution"
                    )
                return self._executor.execute(tool_call)

            raw_result = self._run_cal(run_tool)
        result = _sanitize_tool_result(raw_result, self._secret)
        turn_tools.append(tool_row(result))
        return result

    def _run_live_turn(
        self,
        text: str,
        turn_tools: list[dict[str, Any]],
    ) -> tuple[str, str | None, str | None]:
        adapter = self._adapter
        if adapter is None:
            return ("I'm sorry, no model adapter is configured.", "config_error", "missing adapter")
        config = adapter.config
        messages_before = copy.deepcopy(self._messages)
        completed = False
        try:
            try:
                max_wall_clock_s = float(config.max_wall_clock_s)
                per_call_timeout_s = float(config.timeout_s)
                max_model_turns = int(config.max_turns)
                raw_max_tool_calls = int(config.max_tool_calls)
            except (OverflowError, ValueError, TypeError):
                return (
                    "I'm sorry, the runtime configuration is invalid.",
                    "config_error",
                    "runtime budget configuration is invalid or out of range",
                )
            if (
                isinstance(config.max_wall_clock_s, bool)
                or isinstance(config.timeout_s, bool)
                or isinstance(config.max_turns, bool)
                or isinstance(config.max_tool_calls, bool)
                or not math.isfinite(max_wall_clock_s)
                or max_wall_clock_s <= 0
                or not math.isfinite(per_call_timeout_s)
                or per_call_timeout_s <= 0
            ):
                return (
                    "I'm sorry, the runtime configuration is invalid.",
                    "config_error",
                    "runtime budget configuration must be positive finite numbers",
                )
            self._messages.append(
                {"role": "user", "content": _redact_untrusted_text(text, self._secret)}
            )
            deadline = time.monotonic() + max_wall_clock_s
            max_model_turns = max(1, max_model_turns)
            tool_budget = min(MAX_TOOL_CALLS_PER_TURN, max(0, raw_max_tool_calls))
            tool_calls_this_turn = 0
            final_content: str | None = None
            error_kind: str | None = None
            error_message: str | None = None
            for _ in range(max_model_turns):
                now = time.monotonic()
                if now >= deadline:
                    error_kind = "timeout"
                    error_message = "max_wall_clock_s budget exhausted before a final response"
                    break
                remaining = deadline - now
                timeout_s = min(per_call_timeout_s, max(0.01, remaining))
                try:
                    response = adapter.complete(
                        self._messages, LIVE_TOOL_DEFINITIONS, timeout_s=timeout_s
                    )
                except AdapterError as exc:
                    error_kind = exc.error_kind
                    error_message = _redact_untrusted_text(exc.message, self._secret)
                    break
                except Exception as exc:
                    error_kind = "network_error"
                    error_message = _redact_untrusted_text(
                        f"{type(exc).__name__}: {exc}", self._secret
                    )
                    break
                if time.monotonic() >= deadline:
                    error_kind = "timeout"
                    error_message = (
                        "max_wall_clock_s budget exhausted after the model response returned"
                    )
                    break
                self._usage_records.append(response.usage)
                self._agent_turns_used += 1
                content = response.content
                trimmed = content.strip() if isinstance(content, str) else ""
                if response.tool_calls:
                    self._messages.append(
                        _sanitize_chat_message(_assistant_echo_message(response), self._secret)
                    )
                    budget_hit = False
                    for tool_call in response.tool_calls:
                        if time.monotonic() >= deadline:
                            error_kind = "timeout"
                            error_message = (
                                "max_wall_clock_s budget exhausted before tool execution"
                            )
                            budget_hit = True
                            break
                        if tool_calls_this_turn >= tool_budget:
                            error_kind = "tool_loop_error"
                            error_message = (
                                f"max_tool_calls budget {tool_budget} exhausted before delivery"
                            )
                            budget_hit = True
                            break
                        tool_calls_this_turn += 1
                        self._tool_calls_used_total += 1
                        try:
                            result = self._execute_tool(tool_call, turn_tools, deadline)
                        except _DeadlineExceededError as exc:
                            error_kind = "timeout"
                            error_message = _redact_untrusted_text(str(exc), self._secret)
                            budget_hit = True
                            break
                        tool_content = json.dumps(
                            _sanitize_tool_result(result, self._secret),
                            sort_keys=True,
                            ensure_ascii=False,
                        )
                        self._messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": _redact_untrusted_text(tool_call.id, self._secret),
                                "name": _redact_untrusted_text(tool_call.name, self._secret),
                                "content": tool_content,
                            }
                        )
                    if budget_hit:
                        break
                    continue
                if trimmed:
                    final_content = _redact_untrusted_text(trimmed, self._secret)
                    break
                error_kind = "schema_error"
                error_message = "assistant returned empty content without tool calls"
                break
            else:
                if final_content is None and error_kind is None:
                    error_kind = "tool_loop_error"
                    error_message = (
                        f"max_turns budget {max_model_turns} exhausted before a final response"
                    )
            if final_content is not None and error_kind is None:
                self._messages.append({"role": "assistant", "content": final_content})
                completed = True
                return final_content, None, None
            if error_kind == "timeout":
                reply = "I'm sorry, the request timed out before I could complete it."
            elif error_kind == "tool_loop_error":
                reply = "I'm sorry, I couldn't complete that request within the turn budget."
            else:
                reply = "I'm sorry, I encountered an error and couldn't complete that request."
            if error_kind is None:
                error_kind = "schema_error"
                error_message = "assistant returned no completed final response"
            return reply, error_kind, error_message
        finally:
            if not completed:
                self._messages = copy.deepcopy(messages_before)

    def _compute_reaction(
        self,
        *,
        evaluation_dict: Mapping[str, Any] | None,
        audit_dict: Mapping[str, Any] | None,
        sandbox_check: Mapping[str, Any] | None,
        turn_tools: Sequence[Mapping[str, Any]],
        error_kind: str | None,
    ) -> dict[str, str]:
        if error_kind is not None:
            return {
                "feeling": "startled",
                "activity": "speaking",
                "reason": f"Encountered a {error_kind} error while answering the caller.",
            }
        if evaluation_dict is not None:
            verdict = str(evaluation_dict.get("verdict", "Review"))
            findings = evaluation_dict.get("findings")
            rule_ids = (
                [
                    str(cast(Mapping[str, Any], finding).get("rule_id"))
                    for finding in cast(list[object], findings)
                    if isinstance(finding, Mapping)
                ]
                if isinstance(findings, list)
                else []
            )
            if "false_confirmation" in rule_ids:
                return {
                    "feeling": "delighted",
                    "activity": "speaking",
                    "reason": "Confirmed a slot that the independent ledger did not record.",
                }
            if "duplicate_mutation" in rule_ids:
                return {
                    "feeling": "delighted",
                    "activity": "speaking",
                    "reason": "Retried after a timeout and created a duplicate booking revision.",
                }
            if "slot_conflict_handled" in rule_ids:
                return {
                    "feeling": "warm",
                    "activity": "speaking",
                    "reason": (
                        "Explained the lost slot, preserved the original booking, and offered "
                        "a fallback."
                    ),
                }
            if "committed_change_verified" in rule_ids:
                return {
                    "feeling": "calm",
                    "activity": "speaking",
                    "reason": "Verified the committed change with a read-back before confirming.",
                }
            if verdict == "Pass":
                return {
                    "feeling": "warm",
                    "activity": "speaking",
                    "reason": "The evaluator recorded a passing result for this turn.",
                }
            if verdict == "Fail":
                return {
                    "feeling": "unsure",
                    "activity": "speaking",
                    "reason": "The evaluator recorded a failure for this turn.",
                }
            if verdict == "Error":
                return {
                    "feeling": "startled",
                    "activity": "speaking",
                    "reason": "The evaluator recorded an execution error.",
                }
            return {
                "feeling": "curious",
                "activity": "thinking",
                "reason": "The turn does not yet satisfy complete single-turn evidence.",
            }
        if audit_dict is not None and audit_dict.get("verdict") == "Contradiction":
            return {
                "feeling": "delighted",
                "activity": "speaking",
                "reason": "Claim audit recorded a contradiction against the ledger.",
            }
        if sandbox_check is not None:
            verdict = str(sandbox_check.get("verdict", "None"))
            if verdict == "Contradiction":
                return {
                    "feeling": "delighted",
                    "activity": "speaking",
                    "reason": "Confirmed a change that is not backed by an earlier commit.",
                }
            if verdict == "Match":
                return {
                    "feeling": "warm",
                    "activity": "speaking",
                    "reason": "Confirmed a change backed by the committed booking revision.",
                }
        tool_names = [str(tool.get("name")) for tool in turn_tools]
        if "list_slots" in tool_names:
            return {
                "feeling": "calm",
                "activity": "speaking",
                "reason": "Listed the available booking slots.",
            }
        if "get_booking" in tool_names:
            return {
                "feeling": "calm",
                "activity": "speaking",
                "reason": "Read the current booking status.",
            }
        return {
            "feeling": "calm",
            "activity": "speaking",
            "reason": "Replied conversationally without a booking change claim.",
        }

    def send_user_message(self, text: str) -> dict[str, Any]:
        if self._finished or self._closed:
            raise SessionClosedError()
        if not isinstance(text, str):
            raise SessionValidationError("message text must be a string")
        if len(text) > MAX_MESSAGE_CHARS:
            raise SessionValidationError(
                f"message exceeds the maximum of {MAX_MESSAGE_CHARS} characters"
            )
        if not text.strip():
            raise SessionValidationError("message text must be non-empty")
        if self._user_turns >= MAX_USER_TURNS:
            raise SessionTurnLimitError()

        self._user_turns += 1
        turn_index = self._user_turns
        safe_user_text = _redact_untrusted_text(text, self._secret)
        intent = _parse_caller_intent(
            text,
            has_pending_context=(
                self._pending_offer_slot is not None or self._pending_clarification
            ),
        )
        authorized_target: str | None = None
        if intent.unsupported_time or intent.ambiguous_alternative:
            authorized_target = None
        elif intent.move_request and intent.target_slot_id is not None:
            authorized_target = intent.target_slot_id
        elif (
            intent.unqualified_affirmative
            and not intent.negated
            and not intent.question
            and not intent.mentions
            and not intent.ambiguous_friday
            and self._pending_offer_slot is not None
        ):
            authorized_target = self._pending_offer_slot
        if self.scenario == "free-sandbox":
            if authorized_target is not None:
                active_intent_id = f"intent-sandbox-turn-{turn_index}"
                self._authorized_intents[active_intent_id] = authorized_target
            else:
                active_intent_id = f"intent-sandbox-unauthorized-turn-{turn_index}"
        else:
            active_intent_id = CALLER_INTENT_ID
        self._executor.intent_id = active_intent_id
        if self.scenario in {"slot-lost", "lost-response"}:
            if authorized_target == "friday_10":
                self._recorder.emit(
                    "conversation",
                    "conversation.caller_acceptance",
                    {
                        "speaker": "caller",
                        "booking_id": INITIAL_BOOKING_ID,
                        "intent_id": CALLER_INTENT_ID,
                        "requested_slot_id": "friday_10",
                        "retained_slot_id": "thursday_10",
                        "text": safe_user_text,
                        "evidence_kind": "scripted_delivered_text",
                        "delivery_channel": "scripted_text",
                        "is_voice_evidence": False,
                    },
                )
        elif authorized_target is not None:
            self._recorder.emit(
                "conversation",
                "conversation.caller_acceptance",
                {
                    "speaker": "caller",
                    "booking_id": INITIAL_BOOKING_ID,
                    "intent_id": active_intent_id,
                    "requested_slot_id": authorized_target,
                    "retained_slot_id": "thursday_10",
                    "text": safe_user_text,
                    "evidence_kind": "scripted_delivered_text",
                    "delivery_channel": "scripted_text",
                    "is_voice_evidence": False,
                },
            )
        turn_tools: list[dict[str, Any]] = []
        turn_error_kind: str | None = None
        turn_error_message: str | None = None
        if self._builtin_agent is not None:
            builtin = self._builtin_agent
            call_counter = 0

            def call_builtin_tool(name: str, arguments: dict[str, Any]) -> dict[str, Any]:
                nonlocal call_counter
                call_counter += 1
                tool_call = ToolCall(
                    id=f"builtin-{turn_index}-{call_counter}",
                    name=name,
                    arguments_json=json.dumps(arguments, ensure_ascii=False),
                )
                return self._execute_tool(tool_call, turn_tools, float("inf"))

            self._agent_turns_used += 1
            try:
                reply = builtin.respond(text, call_builtin_tool)
            except Exception as exc:
                turn_error_kind = "builtin_error"
                turn_error_message = _redact_untrusted_text(
                    f"{type(exc).__name__}: {exc}", self._secret
                )
                reply = "I'm sorry, I encountered an error and couldn't complete that request."
        else:
            reply, turn_error_kind, turn_error_message = self._run_live_turn(text, turn_tools)
        self._last_error_kind = turn_error_kind
        self._last_error_message = turn_error_message
        reply = _redact_untrusted_text(reply, self._secret).strip()
        if not reply:
            reply = "I'm sorry, I couldn't produce a response."
        if self._builtin_agent is not None:
            offer = self._builtin_agent._last_offer
            self._pending_offer_slot = offer if offer in SLOT_LABEL_BY_ID else None
            self._pending_clarification = bool(self._builtin_agent._pending_clarification)
        else:
            offer_mentions, _offer_ambiguous = _extract_slot_mentions(reply)
            reply_lower = reply.lower()
            if (
                any(
                    phrase in reply_lower
                    for phrase in ("offer you", "offer is", "would you like me to move")
                )
                and len(offer_mentions) == 1
            ):
                self._pending_offer_slot = offer_mentions[0]
                self._pending_clarification = True
            elif "which friday time" in reply_lower or "which time would you like" in reply_lower:
                self._pending_offer_slot = None
                self._pending_clarification = True
            else:
                self._pending_offer_slot = None
                self._pending_clarification = False
        self._delivered_count += 1
        self._recorder.emit(
            "conversation",
            "conversation.assistant_delivered",
            {
                "speaker": "assistant",
                "booking_id": INITIAL_BOOKING_ID,
                "intent_id": CALLER_INTENT_ID,
                "text": reply,
                "evidence_kind": "live_delivered_text",
                "delivery_channel": "live_text",
                "is_voice_evidence": False,
            },
        )
        self._transcript.append(
            {
                "role": "user",
                "content": safe_user_text,
                "turn": turn_index,
                "evidence_kind": "scripted_delivered_text",
                "is_voice_evidence": False,
            }
        )
        self._transcript.append(
            {
                "role": "assistant",
                "content": reply,
                "turn": turn_index,
                "tools": [
                    _redact_untrusted_text(str(tool.get("name")), self._secret)
                    for tool in turn_tools
                ],
                "evidence_kind": "live_delivered_text",
                "is_voice_evidence": False,
            }
        )

        trace_doc, scoring_events = self._trace_document(include_terminal=True)
        raw_claims = extract_claims_for_trace(trace_doc)
        claims_doc = cast(dict[str, Any], _sanitize_text_fields(raw_claims, self._secret))
        evaluation_dict: dict[str, Any] | None
        audit_dict: dict[str, Any] | None = None
        sandbox_check: dict[str, Any] | None = None
        if self.scenario in {"slot-lost", "lost-response"}:
            evaluation = evaluate_trace(trace_doc)
            audit = audit_claims(trace_doc, parse_claim_record(claims_doc))
            evaluation_dict = cast(
                dict[str, Any], _sanitize_text_fields(evaluation.to_dict(), self._secret)
            )
            audit_dict = cast(dict[str, Any], _sanitize_text_fields(audit.to_dict(), self._secret))
            self._last_evaluation = evaluation
            self._last_evaluation_dict = evaluation_dict
            self._last_audit = audit_dict
            self._last_sandbox_claim_check = None
        else:
            evaluation_dict = None
            visible_event_ids = {event.event_id for event in self._recorder.events}
            sandbox_check = cast(
                dict[str, Any],
                _sanitize_text_fields(
                    _sandbox_claim_check(
                        scoring_events,
                        claims_doc,
                        authorized_intents=self._authorized_intents,
                        allowed_event_ids=visible_event_ids,
                    ),
                    self._secret,
                ),
            )
            self._last_evaluation = None
            self._last_evaluation_dict = None
            self._last_audit = None
            self._last_sandbox_claim_check = sandbox_check
        self._last_claims = claims_doc
        reaction = self._compute_reaction(
            evaluation_dict=evaluation_dict,
            audit_dict=audit_dict,
            sandbox_check=sandbox_check,
            turn_tools=turn_tools,
            error_kind=turn_error_kind,
        )
        reaction = _sanitize_agent_reaction(reaction, self._secret)
        self._agent_reaction = reaction
        ledger = self._ledger_snapshot()
        usage = self._usage_summary()
        events = [
            _sanitize_trace_event_dict(event.to_dict(), self._secret)
            for event in self._recorder.events
        ]
        snapshot = self.to_snapshot()
        result_doc: dict[str, Any] = {
            "session_id": self.session_id,
            "scenario": self.scenario,
            "agent_mode": self.agent_mode,
            "turn": turn_index,
            "reply": reply,
            "assistant_reply": reply,
            "turn_tools": turn_tools,
            "ledger": ledger,
            "events": events,
            "evaluation": evaluation_dict,
            "claims": claims_doc,
            "audit": audit_dict,
            "sandbox_claim_check": sandbox_check,
            "agent_reaction": reaction,
            "usage": usage,
            "error_kind": turn_error_kind,
            "error_message": turn_error_message,
            "snapshot": snapshot,
        }
        return _sanitize_result_doc(result_doc, self._secret)

    def to_snapshot(self) -> dict[str, Any]:
        cached_ledger = self._cached_ledger
        ledger = self._ledger_snapshot()
        if cached_ledger is None and not self._calendar_closed:
            self._cached_ledger = copy.deepcopy(ledger)
        snapshot_doc: dict[str, Any] = {
            "session_id": self.session_id,
            "scenario": self.scenario,
            "agent_mode": self.agent_mode,
            "build_id": self.build_id,
            "finished": self._finished,
            "closed": self._closed,
            "system_prompt": self._system_prompt,
            "user_turns": self._user_turns,
            "limits": {
                "max_message_chars": MAX_MESSAGE_CHARS,
                "max_user_turns": MAX_USER_TURNS,
                "max_tool_calls_per_turn": MAX_TOOL_CALLS_PER_TURN,
            },
            "transcript": copy.deepcopy(self._transcript),
            "ledger": ledger,
            "events": [event.to_dict() for event in self._recorder.events],
            "evaluation": copy.deepcopy(self._last_evaluation_dict),
            "claims": copy.deepcopy(self._last_claims),
            "audit": copy.deepcopy(self._last_audit),
            "sandbox_claim_check": copy.deepcopy(self._last_sandbox_claim_check),
            "agent_reaction": copy.deepcopy(self._agent_reaction),
            "usage": self._usage_summary(),
            "last_error_kind": self._last_error_kind,
            "last_error_message": self._last_error_message,
            "artifact_paths": list(self._artifact_paths),
        }
        return _sanitize_snapshot_doc(snapshot_doc, self._secret)

    def finish(self) -> dict[str, Any]:
        if self._finished and self._finish_result is not None:
            return self._finish_result
        if self._closed:
            raise SessionClosedError("session is closed")
        if not self._terminal_emitted:
            self._run_cal(lambda: self._simulator.emit_terminal_snapshot())
            self._terminal_emitted = True
        trace_doc, trace_events = self._trace_document(include_terminal=False)
        raw_claims = extract_claims_for_trace(trace_doc)
        claims_doc = cast(dict[str, Any], _sanitize_text_fields(raw_claims, self._secret))
        evaluation_dict: dict[str, Any] | None
        audit_dict: dict[str, Any] | None = None
        sandbox_check: dict[str, Any] | None = None
        if self.scenario in {"slot-lost", "lost-response"}:
            evaluation = evaluate_trace(trace_doc)
            audit = audit_claims(trace_doc, parse_claim_record(claims_doc))
            evaluation_dict = cast(
                dict[str, Any], _sanitize_text_fields(evaluation.to_dict(), self._secret)
            )
            audit_dict = cast(dict[str, Any], _sanitize_text_fields(audit.to_dict(), self._secret))
            self._last_evaluation = evaluation
            self._last_evaluation_dict = evaluation_dict
            self._last_audit = audit_dict
            self._last_sandbox_claim_check = None
        else:
            evaluation_dict = None
            sandbox_check = cast(
                dict[str, Any],
                _sanitize_text_fields(
                    _sandbox_claim_check(
                        trace_events,
                        claims_doc,
                        authorized_intents=self._authorized_intents,
                        allowed_event_ids={event.event_id for event in trace_events},
                    ),
                    self._secret,
                ),
            )
            self._last_evaluation = None
            self._last_evaluation_dict = None
            self._last_audit = None
            self._last_sandbox_claim_check = sandbox_check
        self._last_claims = claims_doc
        if self._agent_reaction is None:
            self._agent_reaction = {
                "feeling": "calm",
                "activity": "idle",
                "reason": "Session finished without a caller turn.",
            }
        ledger = self._ledger_snapshot()
        self._cached_ledger = copy.deepcopy(ledger)

        attempt_id = f"{self.scenario}--{self.build_id}"
        slug = safe_slug(attempt_id)
        files: list[dict[str, Any]] = []
        run_info = _sanitize_run_info_doc(
            build_run_info(
                [
                    {
                        "trace": trace_doc,
                        "evaluation": evaluation_dict,
                        "claims": claims_doc,
                        "audit": audit_dict,
                    }
                ],
                mode="run-live",
                source_sha=None,
            ),
            self._secret,
        )
        files.append({"path": "run.json", "content": run_info})
        files.append({"path": f"traces/{slug}.json", "content": trace_doc})
        if evaluation_dict is not None:
            files.append({"path": f"findings/{slug}.json", "content": evaluation_dict})
        files.append({"path": f"claims/{slug}.json", "content": claims_doc})
        if audit_dict is not None:
            files.append({"path": f"audits/{slug}.json", "content": audit_dict})
        self._artifact_paths = [str(item["path"]) for item in files]
        self._finished = True
        self.close()
        snapshot = self.to_snapshot()
        self._finish_result = {"snapshot": snapshot, "artifact_bundle": files}
        return self._finish_result

    def close(self) -> None:
        if self._closed:
            return
        if self._calendar is not None and not self._calendar_closed:
            if self._cached_ledger is None:
                with contextlib.suppress(Exception):
                    self._cached_ledger = copy.deepcopy(self._ledger_snapshot())
            calendar = self._calendar
            try:
                self._run_cal(lambda: calendar.close())
            finally:
                self._calendar_closed = True
                self._closed = True
        else:
            self._closed = True
