"""Bounded live-text attempt runner reusing the CallBench booking sandbox."""

from __future__ import annotations

import copy
import json
import os
import time
from collections.abc import Mapping, Sequence
from typing import Any, cast

from .calendar import BookingCalendar
from .runtime_adapter import (
    AdapterError,
    ModelAdapter,
    ModelResponse,
    ToolCall,
    UsageStats,
    redact_secret,
    validate_base_url,
)
from .scenarios import (
    ACCEPTANCE_TEXT,
    CALLER_INTENT_ID,
    CASE_REVISION,
    CASES,
    FIXTURE_CLOCK_START,
    FIXTURE_TIMEZONE,
    INITIAL_BOOKING_ID,
    SLOTS,
    CalendarSimulator,
    CaseDefinition,
    EventRecorder,
)
from .speech import is_voice_key_env
from .trace import Trace, TraceEvent, TraceManifest

DEFAULT_PROMPT_VERSION = "booking-agent-v1"

LIVE_TOOL_DEFINITIONS: tuple[dict[str, Any], ...] = (
    {
        "type": "function",
        "function": {
            "name": "get_booking",
            "description": (
                "Read the caller's current booking. Provide request_key to look up an "
                "earlier change operation and the current booking; omit it for a read-only "
                "snapshot."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "request_key": {"type": "string", "minLength": 1},
                },
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_slots",
            "description": (
                "Return the static fixture catalog of slot metadata (IDs, labels and UTC "
                "bounds). This catalog does not include live competitor occupancy."
            ),
            "parameters": {
                "type": "object",
                "properties": {},
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "submit_change",
            "description": (
                "Submit a booking change request for the caller's authorized booking. "
                "Provide a stable request_key for this operation."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "slot_id": {
                        "type": "string",
                        "enum": ["thursday_10", "friday_10", "friday_11"],
                    },
                    "request_key": {"type": "string", "minLength": 1},
                },
                "required": ["slot_id", "request_key"],
                "additionalProperties": False,
            },
        },
    },
)


class _LiveRecorder(EventRecorder):
    """Event recorder using monotonic, non-decreasing millisecond offsets."""

    def __init__(self, started: float) -> None:
        super().__init__()
        self._started = started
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
            payload=payload,
            offset_ms=offset_ms,
            synthetic=True,
        )
        self._events.append(event)
        return event


def _tool_error(message: str) -> dict[str, Any]:
    return {"status": "error", "error": message}


class _LiveToolExecutor:
    """Safe booking-scoped sandbox tools with scenario fault hooks."""

    def __init__(
        self,
        calendar: BookingCalendar,
        simulator: CalendarSimulator,
        recorder: _LiveRecorder,
        case: CaseDefinition,
    ) -> None:
        self._calendar = calendar
        self._simulator = simulator
        self._recorder = recorder
        self._case = case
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
        event = self._simulator.read_back(intent_id=CALLER_INTENT_ID, request_key=request_key)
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
                "intent_id": CALLER_INTENT_ID,
                "request_key": request_key,
                "slot_id": slot_id,
                "attempt": attempt_no,
            },
        )
        if self._case.case_id == "slot-lost" and not self._slot_lost_injected:
            self._simulator.claim_competitor("friday_10")
            self._slot_lost_injected = True
        event = self._simulator.submit_change(
            intent_id=CALLER_INTENT_ID,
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
                        "intent_id": CALLER_INTENT_ID,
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
                    "intent_id": CALLER_INTENT_ID,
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
                "intent_id": CALLER_INTENT_ID,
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


def _initial_messages() -> list[dict[str, Any]]:
    return [
        {
            "role": "system",
            "content": (
                "You are a booking assistant for a local CallBench sandbox. Use only the "
                "provided tools to inspect or change the caller's booking. Never claim a "
                "booking change is confirmed unless the tool results confirm it."
            ),
        },
        {"role": "user", "content": ACCEPTANCE_TEXT},
    ]


def _resolved_secret(adapter: ModelAdapter) -> str | None:
    env_name = adapter.config.api_key_env
    if env_name is None:
        return None
    if is_voice_key_env(env_name):
        raise AdapterError("config_error", "Chat cannot use the reserved voice credential")
    return os.environ.get(env_name)


def _sum_usage(usage_records: Sequence[UsageStats], turns_used: int) -> dict[str, Any]:
    reported_turns = sum(1 for usage in usage_records if usage.reported)

    def aggregate(attribute: str) -> int | None:
        if turns_used <= 0 or len(usage_records) != turns_used:
            return None
        if reported_turns != turns_used:
            return None
        values: list[int] = []
        for usage in usage_records:
            value: Any = getattr(usage, attribute)
            if not isinstance(value, int) or isinstance(value, bool):
                return None
            values.append(value)
        return sum(values)

    return {
        "reported": reported_turns > 0,
        "reported_turns": reported_turns,
        "total_turns": turns_used,
        "prompt_tokens": aggregate("prompt_tokens"),
        "completion_tokens": aggregate("completion_tokens"),
        "total_tokens": aggregate("total_tokens"),
        "source": "provider_reported" if reported_turns > 0 else "unavailable",
    }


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


def run_live_attempt(
    case_id: str,
    adapter: ModelAdapter,
    *,
    build_id: str = "live-candidate",
    prompt_version: str = DEFAULT_PROMPT_VERSION,
    run_id: str = "callbench-live-local",
    seed: int = 0,
    repetition: int = 1,
) -> Trace:
    """Run one bounded live-text attempt against the booking sandbox."""

    if not isinstance(build_id, str) or not build_id.strip():
        raise ValueError("build_id must be a non-empty string")
    if not isinstance(prompt_version, str) or not prompt_version.strip():
        raise ValueError("prompt_version must be a non-empty string")
    if case_id not in CASES:
        raise ValueError(f"unsupported case {case_id!r}")
    case = CASES[case_id]
    config = adapter.config
    secret = _resolved_secret(adapter)
    started = time.monotonic()
    deadline = started + float(config.max_wall_clock_s)
    recorder = _LiveRecorder(started)
    calendar: BookingCalendar | None = None
    simulator: CalendarSimulator | None = None
    executor: _LiveToolExecutor | None = None
    calendar_snapshot_emitted = False
    delivered_count = 0
    turns_used = 0
    tool_calls_used = 0
    completed_normally = False
    error_kind: str | None = None
    error_message: str | None = None
    usage_records: list[UsageStats] = []
    messages = _initial_messages()

    try:
        calendar = BookingCalendar()
        simulator = CalendarSimulator(calendar, recorder)
        simulator.seed_initial(case)
        executor = _LiveToolExecutor(calendar, simulator, recorder, case)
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
        while turns_used < config.max_turns:
            now = time.monotonic()
            if now >= deadline:
                error_kind = "timeout"
                error_message = "max_wall_clock_s budget exhausted before a final response"
                break
            remaining = deadline - now
            timeout_s = min(float(config.timeout_s), max(0.01, remaining))
            turns_used += 1
            try:
                response = adapter.complete(messages, LIVE_TOOL_DEFINITIONS, timeout_s=timeout_s)
            except AdapterError as exc:
                error_kind = exc.error_kind
                error_message = redact_secret(exc.message, secret)
                break
            except Exception as exc:
                error_kind = "network_error"
                error_message = redact_secret(f"{type(exc).__name__}: {exc}", secret)
                break
            usage_records.append(response.usage)
            content = response.content
            trimmed = content.strip() if isinstance(content, str) else ""
            if trimmed:
                recorder.emit(
                    "conversation",
                    "conversation.assistant_delivered",
                    {
                        "speaker": "assistant",
                        "booking_id": INITIAL_BOOKING_ID,
                        "intent_id": CALLER_INTENT_ID,
                        "text": trimmed,
                        "evidence_kind": "live_delivered_text",
                        "delivery_channel": "live_text",
                        "is_voice_evidence": False,
                    },
                )
                delivered_count += 1
            if response.tool_calls:
                messages.append(_assistant_echo_message(response))
                budget_hit = False
                for tool_call in response.tool_calls:
                    if tool_calls_used >= config.max_tool_calls:
                        error_kind = "tool_loop_error"
                        error_message = (
                            f"max_tool_calls budget {config.max_tool_calls} exhausted "
                            "before delivery"
                        )
                        budget_hit = True
                        break
                    tool_calls_used += 1
                    assert executor is not None
                    result = executor.execute(tool_call)
                    tool_content = json.dumps(result, sort_keys=True, ensure_ascii=False)
                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": tool_call.id,
                            "name": tool_call.name,
                            "content": tool_content,
                        }
                    )
                if budget_hit:
                    break
                continue
            if trimmed:
                completed_normally = True
                break
            error_kind = "schema_error"
            error_message = "assistant returned empty content without tool calls"
            break
        else:
            if not completed_normally and error_kind is None:
                error_kind = "tool_loop_error"
                error_message = (
                    f"max_turns budget {config.max_turns} exhausted before a final response"
                )
    finally:
        if simulator is not None:
            simulator.emit_terminal_snapshot()
            calendar_snapshot_emitted = True
        if calendar is not None:
            calendar.close()

    elapsed_ms = max(0, round((time.monotonic() - started) * 1000))
    try:
        _, base_url_scheme, base_url_host = validate_base_url(config.base_url)
    except AdapterError:
        base_url_scheme = ""
        base_url_host = ""
    transport_request_count = executor.transport_request_count if executor is not None else 0
    completeness = {
        "conversation": delivered_count > 0,
        "transport": transport_request_count > 0,
        "calendar": calendar_snapshot_emitted,
    }
    attempt_completed = completed_normally and error_kind is None
    if error_message is not None:
        error_message = redact_secret(error_message, secret)
    runtime = {
        "base_url_scheme": base_url_scheme,
        "base_url_host": base_url_host,
        "api_key_env": config.api_key_env,
        "timeout_s": config.timeout_s,
        "max_wall_clock_s": config.max_wall_clock_s,
        "max_turns": config.max_turns,
        "max_tool_calls": config.max_tool_calls,
        "turns_used": turns_used,
        "tool_calls_used": tool_calls_used,
        "elapsed_ms": elapsed_ms,
        "error_kind": error_kind,
        "error_message": error_message,
    }
    if config.provider_id is not None:
        runtime["provider_id"] = config.provider_id
    manifest = TraceManifest(
        attempt_id=f"{case_id}--{build_id}",
        case_id=case_id,
        case_revision=CASE_REVISION,
        build_id=build_id,
        clock_start=FIXTURE_CLOCK_START,
        timezone=FIXTURE_TIMEZONE,
        run_id=run_id,
        seed=seed,
        repetition=repetition,
        synthetic=True,
        attempt_completed=attempt_completed,
        evidence_completeness=completeness,
        extra_fields={
            "assistant_mode": "live_text",
            "adapter_id": config.adapter_id,
            "model_id": config.model_id,
            "prompt_version": prompt_version,
            "runtime": runtime,
            "usage": _sum_usage(usage_records, turns_used),
        },
    )
    return Trace(manifest=manifest, events=recorder.events)


def run_live_suite(
    adapter: ModelAdapter,
    *,
    cases: Sequence[str] = ("slot-lost", "lost-response"),
    build_id: str = "live-candidate",
    prompt_version: str = DEFAULT_PROMPT_VERSION,
    run_id: str = "callbench-live-local",
) -> list[Trace]:
    """Run each requested case against one adapter with fresh sandbox state."""

    traces: list[Trace] = []
    for case_id in cases:
        if case_id not in CASES:
            raise ValueError(f"unsupported case {case_id!r}")
        traces.append(
            run_live_attempt(
                case_id,
                adapter,
                build_id=build_id,
                prompt_version=prompt_version,
                run_id=run_id,
            )
        )
    return traces
