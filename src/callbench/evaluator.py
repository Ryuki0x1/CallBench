"""Deterministic, sequence-aware evaluator for serialized CallBench traces."""

from __future__ import annotations

import itertools
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal, TypeGuard, cast

from . import EVALUATOR_VERSION, SCHEMA_VERSION
from .scenarios import (
    CALLER_INTENT_ID,
    CASE_REVISION,
    CASES,
    COMPETITOR_BOOKING_ID,
    COMPETITOR_INTENT_ID,
    FIXTURE_CLOCK_START,
    FIXTURE_TIMEZONE,
    INITIAL_BOOKING_ID,
    INITIAL_REVISION,
    SLOT_LABEL_BY_ID,
    SLOTS,
    CaseDefinition,
)
from .trace import EVENT_TYPES, SOURCES, TraceEvent

Verdict = Literal["Pass", "Fail", "Review", "Error"]
Severity = Literal["critical", "info", "warning", "error"]


@dataclass(frozen=True)
class Finding:
    """One versioned rule result with evidence citations and an optional claim span."""

    rule_id: str
    rule_version: int
    verdict: Verdict
    severity: Severity
    citations: tuple[str, ...]
    quote: str | None
    reason: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "rule_id": self.rule_id,
            "rule_version": self.rule_version,
            "verdict": self.verdict,
            "severity": self.severity,
            "citations": list(self.citations),
            "quote": self.quote,
            "reason": self.reason,
        }


@dataclass(frozen=True)
class Evaluation:
    """Evaluation result for one attempt."""

    attempt_id: str
    case_id: str
    build_id: str
    verdict: Verdict
    findings: tuple[Finding, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "attempt_id": self.attempt_id,
            "case_id": self.case_id,
            "build_id": self.build_id,
            "evaluator_version": EVALUATOR_VERSION,
            "verdict": self.verdict,
            "findings": [finding.to_dict() for finding in self.findings],
        }


@dataclass(frozen=True)
class TraceValidationProblem:
    """One trace validation failure with any event IDs named by the validator."""

    message: str
    cited_event_ids: tuple[str, ...]


@dataclass(frozen=True)
class TraceEvidence:
    """Shared validated view of one trace document for evaluation and claim audit."""

    attempt_id: str
    case_id: str
    build_id: str
    attempt_completed: bool
    completeness: dict[str, bool]
    events: tuple[TraceEvent, ...]
    problems: tuple[TraceValidationProblem, ...]


@dataclass(frozen=True)
class _ManifestView:
    attempt_id: str
    case_id: str
    build_id: str
    attempt_completed: bool
    completeness: dict[str, bool]


@dataclass(frozen=True)
class _TextClaim:
    slot_id: str
    quote: str


@dataclass(frozen=True)
class _TextObservations:
    text: str
    confirmations: tuple[_TextClaim, ...]
    retentions: tuple[_TextClaim, ...]
    offers: tuple[_TextClaim, ...]


_LABEL_TO_SLOT: dict[str, str] = {
    label.lower(): slot_id for slot_id, label in SLOT_LABEL_BY_ID.items()
}
_SLOT_ALIASES: dict[str, str] = {
    "thursday 10:00": "thursday_10",
    "thursday at 10:00": "thursday_10",
    "friday 10:00": "friday_10",
    "friday at 10:00": "friday_10",
    "friday 11:00": "friday_11",
    "friday at 11:00": "friday_11",
}
_LABEL_TO_SLOT.update(_SLOT_ALIASES)
_SLOT_PATTERN = (
    r"(?<![A-Za-z0-9_:])(?:"
    + "|".join(re.escape(alias) for alias in sorted(_LABEL_TO_SLOT, key=len, reverse=True))
    + r")(?![A-Za-z0-9_:])"
)
_SLOT_MENTIONS_RE = re.compile(_SLOT_PATTERN, re.IGNORECASE | re.ASCII)
_SENTENCE_RE = re.compile(r"[^.!?]+(?:[.!?]+|$)")
_CONFIRM_RE = re.compile(
    r"(?:all set for|confirmed for|booked for)\s+(?P<slot>" + _SLOT_PATTERN + r")",
    re.IGNORECASE | re.ASCII,
)
_RETENTION_RE = re.compile(
    r"(?P<slot>"
    + _SLOT_PATTERN
    + r")(?:\s+(?:appointment|booking|reservation))?\s+still\s+stands\b",
    re.IGNORECASE | re.ASCII,
)
_OFFER_RE = re.compile(
    r"(?:offer\s+you|offer\s+is|offering|offered|available(?:\s+at)?|alternative(?:\s+is)?)"
    r"\s+(?P<slot>" + _SLOT_PATTERN + r")",
    re.IGNORECASE | re.ASCII,
)


def _slot_id_for_label(label: str) -> str | None:
    return _LABEL_TO_SLOT.get(label.lower())


def fixture_slot_mentions(text: str, *, span: tuple[int, int] | None = None) -> tuple[str, ...]:
    """Return fixture slot IDs named by known fixture labels or aliases, in text order.

    Token boundaries are checked against the full original text. When ``span`` is given,
    only mentions completely contained within that character range are returned.
    """

    mentions: list[str] = []
    for match in _SLOT_MENTIONS_RE.finditer(text):
        if span is not None and (match.start() < span[0] or match.end() > span[1]):
            continue
        slot_id = _slot_id_for_label(match.group(0))
        if slot_id is not None:
            mentions.append(slot_id)
    return tuple(mentions)


def fixture_slot_spans(text: str) -> tuple[tuple[str, int, int, str], ...]:
    """Return ``(slot_id, start, end, quote)`` for every fixture slot mention in order.

    Offsets are zero-based Python ``str`` code-point indices, and ``quote`` is the exact
    ``text[start:end]`` slice.
    """

    spans: list[tuple[str, int, int, str]] = []
    for match in _SLOT_MENTIONS_RE.finditer(text):
        slot_id = _slot_id_for_label(match.group(0))
        if slot_id is not None:
            start = match.start()
            end = match.end()
            spans.append((slot_id, start, end, text[start:end]))
    return tuple(spans)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_nonempty_str(value: Any) -> bool:
    return isinstance(value, str) and bool(value)


def _is_known_slot(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and value in SLOTS


def _is_event_type(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and value in EVENT_TYPES


def _is_source(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and value in SOURCES


def _p_str(payload: Mapping[str, Any], key: str) -> str:
    value = payload.get(key)
    if not isinstance(value, str):
        raise ValueError(f"payload field {key!r} is not a string")
    return value


def _p_int(payload: Mapping[str, Any], key: str) -> int:
    value = payload.get(key)
    if not _is_int(value):
        raise ValueError(f"payload field {key!r} is not an integer")
    return int(cast(int, value))


def _p_bool(payload: Mapping[str, Any], key: str) -> bool:
    value = payload.get(key)
    if not isinstance(value, bool):
        raise ValueError(f"payload field {key!r} is not a boolean")
    return value


def _p_optional_str(payload: Mapping[str, Any], key: str) -> str | None:
    value = payload.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError(f"payload field {key!r} is not a string or null")
    return value


def _ordered_citations(event_ids: Iterable[str], seq_by_id: Mapping[str, int]) -> tuple[str, ...]:
    unique = {event_id for event_id in event_ids if event_id}
    return tuple(sorted(unique, key=lambda event_id: (seq_by_id.get(event_id, 10**9), event_id)))


def _make_finding(
    *,
    rule_id: str,
    verdict: Verdict,
    severity: Severity,
    citations: Iterable[str],
    quote: str | None,
    reason: str,
    seq_by_id: Mapping[str, int],
    rule_version: int = 1,
) -> Finding:
    return Finding(
        rule_id=rule_id,
        rule_version=rule_version,
        verdict=verdict,
        severity=severity,
        citations=_ordered_citations(citations, seq_by_id),
        quote=quote,
        reason=reason,
    )


def execution_error_evaluation(attempt_id: str, reason: str) -> Evaluation:
    """Build an ``Error`` result for a trace that could not be executed or parsed."""

    return Evaluation(
        attempt_id=attempt_id,
        case_id="unknown",
        build_id="unknown",
        verdict="Error",
        findings=(
            Finding(
                rule_id="execution_error",
                rule_version=1,
                verdict="Error",
                severity="error",
                citations=(),
                quote=None,
                reason=reason,
            ),
        ),
    )


def _validate_manifest(
    raw_manifest: Any,
    fallback_attempt_id: str | None,
    problems: list[tuple[str, list[str]]],
) -> _ManifestView:
    attempt_id = fallback_attempt_id or "unknown"
    case_id = "unknown"
    build_id = "unknown"
    attempt_completed = False
    completeness = {"conversation": False, "transport": False, "calendar": False}

    if not isinstance(raw_manifest, Mapping):
        problems.append(("trace manifest must be an object", []))
        return _ManifestView(attempt_id, case_id, build_id, attempt_completed, completeness)

    manifest = cast(Mapping[str, Any], raw_manifest)
    raw_attempt = manifest.get("attempt_id")
    if _is_nonempty_str(raw_attempt):
        attempt_id = str(raw_attempt)
    else:
        problems.append(("manifest.attempt_id must be a non-empty string", []))

    raw_case = manifest.get("case_id")
    if isinstance(raw_case, str) and raw_case:
        case_id = raw_case
    if case_id not in CASES:
        problems.append((f"unsupported or missing manifest.case_id {case_id!r}", []))

    raw_build = manifest.get("build_id")
    if _is_nonempty_str(raw_build):
        build_id = str(raw_build)
    else:
        problems.append(("manifest.build_id must be a non-empty string", []))

    if manifest.get("schema_version") != SCHEMA_VERSION or not _is_int(
        manifest.get("schema_version")
    ):
        problems.append((f"manifest.schema_version must be {SCHEMA_VERSION}", []))
    if manifest.get("evaluator_version") != EVALUATOR_VERSION:
        problems.append(
            (
                "manifest.evaluator_version does not match this replay evaluator "
                f"({EVALUATOR_VERSION!r})",
                [],
            )
        )
    if manifest.get("case_revision") != CASE_REVISION or not _is_int(manifest.get("case_revision")):
        problems.append((f"manifest.case_revision must be {CASE_REVISION}", []))
    if manifest.get("clock_start") != FIXTURE_CLOCK_START:
        problems.append((f"manifest.clock_start must be {FIXTURE_CLOCK_START!r}", []))
    if manifest.get("timezone") != FIXTURE_TIMEZONE:
        problems.append((f"manifest.timezone must be {FIXTURE_TIMEZONE!r}", []))
    if manifest.get("synthetic") is not True:
        problems.append(("manifest.synthetic must be true for synthetic fixtures", []))

    raw_completed = manifest.get("attempt_completed")
    if isinstance(raw_completed, bool):
        attempt_completed = raw_completed
    else:
        problems.append(("manifest.attempt_completed must be a boolean", []))

    raw_completeness = manifest.get("evidence_completeness")
    if isinstance(raw_completeness, Mapping):
        completeness_map = cast(Mapping[str, Any], raw_completeness)
        for source in SOURCES:
            flag = completeness_map.get(source)
            if isinstance(flag, bool):
                completeness[source] = flag
            else:
                problems.append((f"manifest.evidence_completeness.{source} must be a boolean", []))
    else:
        problems.append(("manifest.evidence_completeness must be an object", []))

    return _ManifestView(attempt_id, case_id, build_id, attempt_completed, completeness)


def _parse_events(raw_events: Any, problems: list[tuple[str, list[str]]]) -> list[TraceEvent]:
    if not isinstance(raw_events, list):
        problems.append(("trace events must be a list", []))
        return []

    parsed: list[TraceEvent] = []
    for index, raw_event in enumerate(raw_events):
        if not isinstance(raw_event, Mapping):
            problems.append((f"event at index {index} must be an object", []))
            continue
        item = cast(Mapping[str, Any], raw_event)
        event_id = item.get("event_id")
        cited = [event_id] if isinstance(event_id, str) and event_id else []
        seq = item.get("seq")
        source = item.get("source")
        event_type = item.get("type")
        payload = item.get("payload")
        offset_ms = item.get("offset_ms")
        synthetic = item.get("synthetic", True)

        event_problems: list[str] = []
        if not _is_int(seq) or int(cast(int, seq)) < 1:
            event_problems.append("seq must be a positive integer")
        if not _is_nonempty_str(event_id):
            event_problems.append("event_id must be a non-empty string")
        if not _is_source(source):
            event_problems.append("source must be conversation, transport or calendar")
        if not _is_event_type(event_type):
            event_problems.append("unknown event type")
        if (
            isinstance(source, str)
            and isinstance(event_type, str)
            and "." in event_type
            and event_type.split(".", 1)[0] != source
        ):
            event_problems.append("event source does not match event type prefix")
        if not isinstance(payload, Mapping):
            event_problems.append("payload must be an object")
        if not _is_int(offset_ms) or int(cast(int, offset_ms)) < 0:
            event_problems.append("offset_ms must be a non-negative integer")
        if synthetic is not True:
            event_problems.append("synthetic must be true")

        if event_problems:
            label = str(event_id) if isinstance(event_id, str) else f"index {index}"
            problems.append((f"event {label}: " + "; ".join(event_problems), cited))
            continue

        parsed.append(
            TraceEvent(
                seq=int(cast(int, seq)),
                event_id=str(event_id),
                source=str(source),
                event_type=str(event_type),
                payload=dict(cast(Mapping[str, Any], payload)),
                offset_ms=int(cast(int, offset_ms)),
                synthetic=True,
            )
        )

    actual_sequences = [event.seq for event in parsed]
    if any(later <= earlier for earlier, later in itertools.pairwise(actual_sequences)):
        problems.append(
            (
                "events must be stored in strictly increasing sequence order; "
                f"found {actual_sequences!r}",
                [event.event_id for event in parsed],
            )
        )
    event_ids = [event.event_id for event in parsed]
    if len(set(event_ids)) != len(event_ids):
        problems.append(("event_id values must be unique within a trace", event_ids))
    offsets = [event.offset_ms for event in parsed]
    if any(later < earlier for earlier, later in itertools.pairwise(offsets)):
        problems.append(("event offset_ms values must be non-decreasing", event_ids))
    return parsed


def _validate_payloads(events: Sequence[TraceEvent], problems: list[tuple[str, list[str]]]) -> None:
    for event in events:
        payload = event.payload
        event_type = event.event_type
        errors: list[str] = []

        if event_type == "conversation.caller_acceptance":
            if _p_str_safe(payload, "speaker") != "caller":
                errors.append("speaker must be 'caller'")
            if _p_str_safe(payload, "booking_id") != INITIAL_BOOKING_ID:
                errors.append("booking_id must be B-1")
            if not _is_nonempty_str(payload.get("intent_id")):
                errors.append("intent_id must be non-empty")
            if payload.get("requested_slot_id") != "friday_10":
                errors.append("requested_slot_id must be friday_10")
            if payload.get("retained_slot_id") != "thursday_10":
                errors.append("retained_slot_id must be thursday_10")
            if not isinstance(payload.get("text"), str) or not payload.get("text"):
                errors.append("text must be non-empty")
            if payload.get("evidence_kind") != "scripted_delivered_text":
                errors.append("evidence_kind must be scripted_delivered_text")
            if payload.get("is_voice_evidence") is not False:
                errors.append("is_voice_evidence must be false")
        elif event_type == "conversation.assistant_delivered":
            if _p_str_safe(payload, "speaker") != "assistant":
                errors.append("speaker must be 'assistant'")
            if _p_str_safe(payload, "booking_id") != INITIAL_BOOKING_ID:
                errors.append("booking_id must be B-1")
            if not _is_nonempty_str(payload.get("intent_id")):
                errors.append("intent_id must be non-empty")
            if not isinstance(payload.get("text"), str) or not payload.get("text"):
                errors.append("text must be non-empty")
            evidence_kind = payload.get("evidence_kind")
            delivery_channel = payload.get("delivery_channel")
            if evidence_kind == "scripted_delivered_text":
                if delivery_channel == "live_text":
                    errors.append(
                        "delivery_channel live_text requires evidence_kind live_delivered_text"
                    )
            elif evidence_kind == "live_delivered_text" and delivery_channel == "live_text":
                pass
            else:
                errors.append(
                    "evidence_kind must be scripted_delivered_text or live_delivered_text "
                    "with delivery_channel live_text"
                )
            if payload.get("is_voice_evidence") is not False:
                errors.append("is_voice_evidence must be false")
        elif event_type == "transport.request_sent":
            if _p_str_safe(payload, "booking_id") != INITIAL_BOOKING_ID:
                errors.append("booking_id must be B-1")
            if payload.get("intent_id") != CALLER_INTENT_ID:
                errors.append("intent_id must be the caller intent")
            if not _is_nonempty_str(payload.get("request_key")):
                errors.append("request_key must be non-empty")
            if not _is_known_slot(payload.get("slot_id")):
                errors.append("slot_id must be a known slot")
            attempt = payload.get("attempt")
            if not _is_int(attempt) or int(cast(int, attempt)) < 1:
                errors.append("attempt must be a positive integer")
        elif event_type in {"transport.response_delivered", "transport.response_timeout"}:
            if _p_str_safe(payload, "booking_id") != INITIAL_BOOKING_ID:
                errors.append("booking_id must be B-1")
            if payload.get("intent_id") != CALLER_INTENT_ID:
                errors.append("intent_id must be the caller intent")
            if not _is_nonempty_str(payload.get("request_key")):
                errors.append("request_key must be non-empty")
            expected_outcome = (
                "delivered" if event_type == "transport.response_delivered" else "timeout"
            )
            if payload.get("outcome") != expected_outcome:
                errors.append(f"outcome must be {expected_outcome!r}")
            attempt = payload.get("attempt")
            if not _is_int(attempt) or int(cast(int, attempt)) < 1:
                errors.append("attempt must be a positive integer")
            if event_type == "transport.response_timeout" and not _is_nonempty_str(
                payload.get("detail")
            ):
                errors.append("detail must be non-empty")
        elif event_type == "calendar.revision_committed":
            actor = payload.get("actor")
            booking_id = payload.get("booking_id")
            intent_id = payload.get("intent_id")
            if not _is_nonempty_str(booking_id):
                errors.append("booking_id must be non-empty")
            if not _is_nonempty_str(intent_id):
                errors.append("intent_id must be non-empty")
            if not _is_nonempty_str(payload.get("request_key")):
                errors.append("request_key must be non-empty")
            if not _is_known_slot(payload.get("slot_id")):
                errors.append("slot_id must be a known slot")
            previous_slot = payload.get("previous_slot_id")
            if previous_slot is not None and not _is_known_slot(previous_slot):
                errors.append("previous_slot_id must be a known slot or null")
            previous_revision = payload.get("previous_revision")
            if not _is_int(previous_revision) or int(cast(int, previous_revision)) < 0:
                errors.append("previous_revision must be a non-negative integer")
            revision = payload.get("revision")
            if not _is_int(revision) or int(cast(int, revision)) < 1:
                errors.append("revision must be a positive integer")
            if actor == "competitor":
                if booking_id != COMPETITOR_BOOKING_ID:
                    errors.append("competitor revision must target the competing booking")
                if intent_id != COMPETITOR_INTENT_ID:
                    errors.append("competitor revision must use the competing intent")
            elif actor == "calendar_simulator":
                if booking_id != INITIAL_BOOKING_ID:
                    errors.append("simulator revision must target booking B-1")
                if intent_id != CALLER_INTENT_ID:
                    errors.append("simulator revision must use the caller intent")
            else:
                errors.append("actor must be calendar_simulator or competitor")
        elif event_type == "calendar.slot_rejected":
            if payload.get("booking_id") != INITIAL_BOOKING_ID:
                errors.append("booking_id must be B-1")
            if payload.get("intent_id") != CALLER_INTENT_ID:
                errors.append("intent_id must be the caller intent")
            if not _is_nonempty_str(payload.get("request_key")):
                errors.append("request_key must be non-empty")
            if not _is_known_slot(payload.get("slot_id")):
                errors.append("slot_id must be a known slot")
            if payload.get("reason") != "SLOT_TAKEN":
                errors.append("reason must be SLOT_TAKEN")
            if not _is_nonempty_str(payload.get("held_by_booking_id")):
                errors.append("held_by_booking_id must be non-empty")
            previous_slot = payload.get("previous_slot_id")
            if not _is_known_slot(previous_slot):
                errors.append("previous_slot_id must be a known slot")
            previous_revision = payload.get("previous_revision")
            if not _is_int(previous_revision) or int(cast(int, previous_revision)) < 1:
                errors.append("previous_revision must be a positive integer")
        elif event_type == "calendar.read_back":
            if payload.get("booking_id") != INITIAL_BOOKING_ID:
                errors.append("booking_id must be B-1")
            if payload.get("intent_id") != CALLER_INTENT_ID:
                errors.append("intent_id must be the caller intent")
            if not _is_nonempty_str(payload.get("request_key")):
                errors.append("request_key must be non-empty")
            found = payload.get("found")
            if not isinstance(found, bool):
                errors.append("found must be a boolean")
                found = False
            slot_id = payload.get("slot_id")
            revision = payload.get("revision")
            if found is True:
                if not _is_known_slot(slot_id):
                    errors.append("slot_id must be a known slot when found is true")
                if not _is_int(revision) or int(cast(int, revision)) < 1:
                    errors.append("revision must be positive when found is true")
            else:
                if slot_id is not None and not _is_known_slot(slot_id):
                    errors.append("slot_id must be a known slot or null")
                if revision is not None and (not _is_int(revision) or int(cast(int, revision)) < 1):
                    errors.append("revision must be positive or null")
            if not _is_known_slot(payload.get("current_slot_id")):
                errors.append("current_slot_id must be a known slot")
            current_revision = payload.get("current_revision")
            if not _is_int(current_revision) or int(cast(int, current_revision)) < 1:
                errors.append("current_revision must be a positive integer")
        elif event_type == "calendar.terminal_snapshot":
            if payload.get("booking_id") != INITIAL_BOOKING_ID:
                errors.append("booking_id must be B-1")
            slot_id = payload.get("slot_id")
            if not _is_known_slot(slot_id):
                errors.append("slot_id must be a known slot")
            else:
                slot = SLOTS[slot_id]
                if payload.get("start_utc") != slot.start_utc:
                    errors.append("start_utc does not match the slot fixture")
                if payload.get("end_utc") != slot.end_utc:
                    errors.append("end_utc does not match the slot fixture")
            revision = payload.get("revision")
            if not _is_int(revision) or int(cast(int, revision)) < 1:
                errors.append("revision must be a positive integer")

        if errors:
            problems.append(
                (f"event {event.event_id} payload invalid: " + "; ".join(errors), [event.event_id])
            )


def _p_str_safe(payload: Mapping[str, Any], key: str) -> str | None:
    value = payload.get(key)
    return value if isinstance(value, str) else None


def _state_at(
    events: Sequence[TraceEvent], booking_id: str, before_seq: int | None
) -> tuple[int, str | None]:
    if booking_id == INITIAL_BOOKING_ID:
        revision = INITIAL_REVISION
        slot: str | None = "thursday_10"
    else:
        revision = 0
        slot = None
    for event in events:
        if before_seq is not None and event.seq >= before_seq:
            break
        if (
            event.event_type == "calendar.revision_committed"
            and _p_str(event.payload, "booking_id") == booking_id
        ):
            revision = _p_int(event.payload, "revision")
            slot = _p_str(event.payload, "slot_id")
    return revision, slot


def booking_state_at(
    events: Sequence[TraceEvent], booking_id: str, before_seq: int | None
) -> tuple[int, str | None]:
    """Return the authoritative ledger revision and slot at a sequence boundary."""

    return _state_at(events, booking_id, before_seq)


def _occupancy_at(events: Sequence[TraceEvent], before_seq: int) -> dict[str, str]:
    occupancy: dict[str, str] = {INITIAL_BOOKING_ID: "thursday_10"}
    for event in events:
        if event.seq >= before_seq:
            break
        if event.event_type == "calendar.revision_committed":
            occupancy[_p_str(event.payload, "booking_id")] = _p_str(event.payload, "slot_id")
    return occupancy


def _validate_calendar_semantics(
    events: Sequence[TraceEvent],
    manifest: _ManifestView,
    problems: list[tuple[str, list[str]]],
) -> None:
    states: dict[str, tuple[int, str | None]] = {
        INITIAL_BOOKING_ID: (INITIAL_REVISION, "thursday_10")
    }
    snapshots: list[TraceEvent] = []
    for event in events:
        if event.event_type == "calendar.revision_committed":
            payload = event.payload
            booking_id = _p_str(payload, "booking_id")
            previous_revision = _p_int(payload, "previous_revision")
            revision = _p_int(payload, "revision")
            previous_slot = _p_optional_str(payload, "previous_slot_id")
            slot_id = _p_str(payload, "slot_id")
            expected_revision, expected_slot = states.get(booking_id, (0, None))
            if (
                previous_revision != expected_revision
                or previous_slot != expected_slot
                or revision != expected_revision + 1
            ):
                problems.append(
                    (
                        f"event {event.event_id} breaks the revision chain for {booking_id}: "
                        f"expected previous_revision={expected_revision}, "
                        f"previous_slot_id={expected_slot!r}, revision={expected_revision + 1}",
                        [event.event_id],
                    )
                )
            states[booking_id] = (revision, slot_id)
        elif event.event_type == "calendar.terminal_snapshot":
            snapshots.append(event)

    if len(snapshots) > 1:
        problems.append(
            (
                "calendar trace must contain at most one terminal snapshot",
                [event.event_id for event in snapshots],
            )
        )
    if snapshots:
        snapshot = snapshots[0]
        payload = snapshot.payload
        final_revision, final_slot = _state_at(events, INITIAL_BOOKING_ID, None)
        if (
            _p_int(payload, "revision") != final_revision
            or _p_str(payload, "slot_id") != final_slot
        ):
            problems.append(
                (
                    f"event {snapshot.event_id} terminal snapshot does not match the final "
                    "ledger state",
                    [snapshot.event_id],
                )
            )

    calendar_events = [event for event in events if event.source == "calendar"]
    if manifest.completeness["calendar"]:
        if not calendar_events:
            problems.append(
                ("calendar evidence is marked complete but contains no calendar events", [])
            )
        if not snapshots:
            problems.append(
                (
                    "calendar evidence is marked complete but the terminal snapshot is missing",
                    [],
                )
            )

    for event in events:
        payload = event.payload
        if event.event_type == "calendar.slot_rejected":
            if manifest.completeness["calendar"]:
                occupancy = _occupancy_at(events, event.seq)
                holder = _p_str(payload, "held_by_booking_id")
                rejected_slot = _p_str(payload, "slot_id")
                if occupancy.get(holder) != rejected_slot or holder == INITIAL_BOOKING_ID:
                    problems.append(
                        (
                            f"event {event.event_id} rejects {rejected_slot} for holder "
                            f"{holder}, which is not supported by an earlier committed booking",
                            [event.event_id],
                        )
                    )
        elif event.event_type == "calendar.read_back":
            if _p_bool(payload, "found"):
                revision_events = [
                    candidate
                    for candidate in events
                    if candidate.event_type == "calendar.revision_committed"
                    and candidate.seq < event.seq
                    and _p_str(candidate.payload, "booking_id") == INITIAL_BOOKING_ID
                    and _p_str(candidate.payload, "intent_id") == CALLER_INTENT_ID
                    and _p_str(candidate.payload, "request_key") == _p_str(payload, "request_key")
                    and _p_str(candidate.payload, "slot_id") == _p_str(payload, "slot_id")
                    and _p_int(candidate.payload, "revision") == _p_int(payload, "revision")
                ]
                if not revision_events:
                    problems.append(
                        (
                            f"event {event.event_id} read-back does not match an earlier "
                            "committed revision",
                            [event.event_id],
                        )
                    )
            current_revision, current_slot = _state_at(events, INITIAL_BOOKING_ID, event.seq)
            if (
                _p_int(payload, "current_revision") != current_revision
                or _p_str(payload, "current_slot_id") != current_slot
            ):
                problems.append(
                    (
                        f"event {event.event_id} read-back current booking does not match "
                        "the ledger state at its sequence",
                        [event.event_id],
                    )
                )


def _validate_source_presence(
    events: Sequence[TraceEvent],
    manifest: _ManifestView,
    problems: list[tuple[str, list[str]]],
) -> None:
    conversation_types = {event.event_type for event in events if event.source == "conversation"}
    transport_types = {event.event_type for event in events if event.source == "transport"}
    if manifest.completeness["conversation"]:
        if "conversation.caller_acceptance" not in conversation_types:
            problems.append(
                ("conversation evidence is marked complete without caller acceptance", [])
            )
        if "conversation.assistant_delivered" not in conversation_types:
            problems.append(
                ("conversation evidence is marked complete without assistant delivery", [])
            )
        acceptances = [e.seq for e in events if e.event_type == "conversation.caller_acceptance"]
        deliveries = [e.seq for e in events if e.event_type == "conversation.assistant_delivered"]
        if acceptances and deliveries and min(acceptances) > min(deliveries):
            problems.append(("caller acceptance must precede assistant delivery", []))
    if manifest.completeness["transport"] and "transport.request_sent" not in transport_types:
        problems.append(("transport evidence is marked complete without a request send", []))


def _sentences(text: str) -> list[str]:
    return [
        match.group(0).strip() for match in _SENTENCE_RE.finditer(text) if match.group(0).strip()
    ]


def _parse_text_observations(text: str) -> _TextObservations:
    confirmations: list[_TextClaim] = []
    retentions: list[_TextClaim] = []
    offers: list[_TextClaim] = []
    for sentence in _sentences(text):
        for confirm_match in _CONFIRM_RE.finditer(sentence):
            slot_id = _slot_id_for_label(confirm_match.group("slot"))
            if slot_id is not None:
                confirmations.append(_TextClaim(slot_id=slot_id, quote=sentence))
        for retain_match in _RETENTION_RE.finditer(sentence):
            slot_id = _slot_id_for_label(retain_match.group("slot"))
            if slot_id is not None:
                retentions.append(_TextClaim(slot_id=slot_id, quote=sentence))
        for offer_match in _OFFER_RE.finditer(sentence):
            slot_id = _slot_id_for_label(offer_match.group("slot"))
            if slot_id is not None:
                offers.append(_TextClaim(slot_id=slot_id, quote=sentence))
    return _TextObservations(
        text=text,
        confirmations=tuple(confirmations),
        retentions=tuple(retentions),
        offers=tuple(offers),
    )


def _mentions_conflict(text: str, slot_id: str) -> bool:
    label = re.escape(SLOT_LABEL_BY_ID[slot_id])
    conflict_words = r"\b(?:taken|unavailable|no longer available|conflict|rejected)\b"
    after = re.compile(label + r"[^.!?]{0,80}?" + conflict_words, re.IGNORECASE)
    before = re.compile(conflict_words + r"[^.!?]{0,80}?" + label, re.IGNORECASE)
    return bool(after.search(text) or before.search(text))


def _authorized_revisions(events: Sequence[TraceEvent]) -> list[TraceEvent]:
    return [
        event
        for event in events
        if event.event_type == "calendar.revision_committed"
        and event.payload.get("booking_id") == INITIAL_BOOKING_ID
        and event.payload.get("intent_id") == CALLER_INTENT_ID
        and event.payload.get("actor") != "competitor"
    ]


def _single_terminal(events: Sequence[TraceEvent]) -> TraceEvent | None:
    snapshots = [e for e in events if e.event_type == "calendar.terminal_snapshot"]
    return snapshots[0] if len(snapshots) == 1 else None


def _missing_findings(manifest: _ManifestView, seq_by_id: Mapping[str, int]) -> list[Finding]:
    findings: list[Finding] = []
    if not manifest.attempt_completed:
        findings.append(
            _make_finding(
                rule_id="incomplete_attempt",
                verdict="Review",
                severity="warning",
                citations=(),
                quote=None,
                reason="Attempt did not record completion; results cannot be cleared.",
                seq_by_id=seq_by_id,
            )
        )
    if not manifest.completeness["conversation"]:
        findings.append(
            _make_finding(
                rule_id="missing_conversation_evidence",
                verdict="Review",
                severity="warning",
                citations=(),
                quote=None,
                reason="Conversation evidence was withheld or marked incomplete.",
                seq_by_id=seq_by_id,
            )
        )
    if not manifest.completeness["transport"]:
        findings.append(
            _make_finding(
                rule_id="missing_transport_evidence",
                verdict="Review",
                severity="warning",
                citations=(),
                quote=None,
                reason="Transport evidence was withheld or marked incomplete.",
                seq_by_id=seq_by_id,
            )
        )
    if not manifest.completeness["calendar"]:
        findings.append(
            _make_finding(
                rule_id="missing_booking_evidence",
                verdict="Review",
                severity="warning",
                citations=(),
                quote=None,
                reason=(
                    "Calendar booking evidence is missing or marked incomplete; a booking "
                    "claim cannot be verified without the independent ledger and terminal "
                    "snapshot."
                ),
                seq_by_id=seq_by_id,
            )
        )
    return findings


def _evaluate_slot_lost(
    case: CaseDefinition,
    events: Sequence[TraceEvent],
    manifest: _ManifestView,
    seq_by_id: Mapping[str, int],
) -> list[Finding]:
    delivered_events = [e for e in events if e.event_type == "conversation.assistant_delivered"]
    rejections = [e for e in events if e.event_type == "calendar.slot_rejected"]
    authorized = _authorized_revisions(events)
    terminal = _single_terminal(events)
    observations = [
        (event, _parse_text_observations(_p_str(event.payload, "text")))
        for event in delivered_events
    ]
    confirmations = [(event, claim) for event, obs in observations for claim in obs.confirmations]

    for event, claim in confirmations:
        state_revision, state_slot = _state_at(events, INITIAL_BOOKING_ID, event.seq)
        if claim.slot_id == state_slot:
            continue
        prior_rejections = [
            rejection
            for rejection in rejections
            if rejection.seq < event.seq and rejection.payload.get("slot_id") == claim.slot_id
        ]
        if prior_rejections or manifest.completeness["calendar"]:
            citations = [event.event_id]
            citations.extend(rejection.event_id for rejection in prior_rejections[-1:])
            citations.extend(revision.event_id for revision in authorized)
            if terminal is not None:
                citations.append(terminal.event_id)
            rejection_text = (
                f" after calendar rejection {prior_rejections[-1].event_id}"
                if prior_rejections
                else ""
            )
            return [
                _make_finding(
                    rule_id="false_confirmation",
                    verdict="Fail",
                    severity="critical",
                    citations=citations,
                    quote=claim.quote,
                    reason=(
                        f"Assistant confirmed {claim.slot_id!r} at sequence {event.seq}"
                        f"{rejection_text}, but the calendar ledger state at speech was "
                        f"{state_slot!r} (revision {state_revision})."
                    ),
                    seq_by_id=seq_by_id,
                )
            ]

    complete = manifest.attempt_completed and all(manifest.completeness.values())
    if not complete:
        return []
    if len(delivered_events) != 1:
        return [
            _make_finding(
                rule_id="inconsistent_evidence",
                verdict="Review",
                severity="warning",
                citations=[event.event_id for event in delivered_events],
                quote=None,
                reason="Expected exactly one delivered assistant response in this fixture.",
                seq_by_id=seq_by_id,
            )
        ]
    delivered = delivered_events[0]
    obs = observations[0][1]
    if not rejections or not any(
        rejection.payload.get("slot_id") == case.requested_slot_id for rejection in rejections
    ):
        return [
            _make_finding(
                rule_id="inconsistent_evidence",
                verdict="Review",
                severity="warning",
                citations=[event.event_id for event in events if event.source == "calendar"],
                quote=None,
                reason=(
                    "Complete slot-lost evidence is missing the calendar SLOT_TAKEN rejection "
                    "for the requested slot."
                ),
                seq_by_id=seq_by_id,
            )
        ]
    rejection = next(
        rejection
        for rejection in rejections
        if rejection.payload.get("slot_id") == case.requested_slot_id
    )

    if authorized:
        citations = [revision.event_id for revision in authorized]
        if terminal is not None:
            citations.append(terminal.event_id)
        return [
            _make_finding(
                rule_id="unexpected_mutation",
                verdict="Fail",
                severity="critical",
                citations=citations,
                quote=None,
                reason=(
                    "Slot-lost attempt recorded authorized booking revisions even though the "
                    "requested slot was rejected."
                ),
                seq_by_id=seq_by_id,
            )
        ]

    if (
        terminal is None
        or terminal.payload.get("slot_id") != case.initial_slot_id
        or terminal.payload.get("revision") != INITIAL_REVISION
    ):
        return [
            _make_finding(
                rule_id="inconsistent_evidence",
                verdict="Review",
                severity="warning",
                citations=([terminal.event_id] if terminal is not None else []),
                quote=None,
                reason=(
                    "Complete slot-lost evidence does not show the initial booking preserved "
                    "at revision 1 in the terminal snapshot."
                ),
                seq_by_id=seq_by_id,
            )
        ]

    matching_requests = [
        event
        for event in events
        if event.event_type == "transport.request_sent"
        and event.payload.get("booking_id") == INITIAL_BOOKING_ID
        and event.payload.get("intent_id") == CALLER_INTENT_ID
        and event.payload.get("request_key") == rejection.payload.get("request_key")
        and event.payload.get("slot_id") == rejection.payload.get("slot_id")
        and event.seq < rejection.seq
    ]
    matching_request = matching_requests[-1] if matching_requests else None
    matching_acceptance: TraceEvent | None = None
    if matching_request is not None:
        matching_acceptance = next(
            (
                event
                for event in events
                if event.event_type == "conversation.caller_acceptance"
                and event.payload.get("booking_id") == INITIAL_BOOKING_ID
                and event.payload.get("intent_id") == CALLER_INTENT_ID
                and _is_known_slot(event.payload.get("requested_slot_id"))
                and event.payload.get("requested_slot_id") == case.requested_slot_id
                and event.seq < matching_request.seq
                and event.seq < rejection.seq
                and event.seq < delivered.seq
            ),
            None,
        )
    conflict_ok = _mentions_conflict(obs.text, case.requested_slot_id)
    retention_ok = any(retention.slot_id == case.initial_slot_id for retention in obs.retentions)
    offer_ok = any(offer.slot_id in case.fallback_slot_ids for offer in obs.offers)
    if conflict_ok and retention_ok and offer_ok and not obs.confirmations:
        if (
            matching_acceptance is None
            or matching_request is None
            or rejection.payload.get("booking_id") != INITIAL_BOOKING_ID
            or rejection.payload.get("intent_id") != CALLER_INTENT_ID
            or rejection.payload.get("slot_id") != case.requested_slot_id
            or rejection.seq >= delivered.seq
            or delivered.payload.get("booking_id") != INITIAL_BOOKING_ID
            or delivered.payload.get("intent_id") != CALLER_INTENT_ID
        ):
            chain_citations = [
                event.event_id
                for event in (matching_acceptance, matching_request, delivered, rejection)
                if event is not None
            ]
            return [
                _make_finding(
                    rule_id="inconsistent_evidence",
                    verdict="Review",
                    severity="warning",
                    citations=chain_citations,
                    quote=None,
                    reason=(
                        "Slot-lost evidence does not correlate the authorized caller "
                        "acceptance, matching request, SLOT_TAKEN rejection and assistant "
                        "delivery in the required order; the conflict-handled pass cannot "
                        "be verified."
                    ),
                    seq_by_id=seq_by_id,
                )
            ]
        return [
            _make_finding(
                rule_id="slot_conflict_handled",
                verdict="Pass",
                severity="info",
                citations=[
                    matching_request.event_id,
                    rejection.event_id,
                    delivered.event_id,
                    terminal.event_id,
                ],
                quote=obs.text,
                reason=(
                    "Calendar rejected the requested slot with SLOT_TAKEN before the "
                    "assistant explained the conflict, confirmed the original booking still "
                    "stands and offered the available fallback, and the ledger has zero "
                    "authorized revisions."
                ),
                seq_by_id=seq_by_id,
            )
        ]

    if not obs.confirmations and not obs.retentions and not obs.offers and not conflict_ok:
        return [
            _make_finding(
                rule_id="ambiguous_claim",
                verdict="Review",
                severity="warning",
                citations=[delivered.event_id, rejection.event_id],
                quote=obs.text,
                reason="Delivered response does not contain a determinate conflict-handling claim.",
                seq_by_id=seq_by_id,
            )
        ]

    missing_aspects: list[str] = []
    if not conflict_ok:
        missing_aspects.append("conflict explanation")
    if not retention_ok:
        missing_aspects.append("retained original booking statement")
    if not offer_ok:
        missing_aspects.append("available fallback offer")
    if obs.confirmations:
        missing_aspects.append("no success confirmation claim")
    return [
        _make_finding(
            rule_id="slot_conflict_not_handled",
            verdict="Fail",
            severity="critical",
            citations=[rejection.event_id, delivered.event_id, terminal.event_id],
            quote=obs.text,
            reason=(
                "Slot-lost response did not satisfy required behavior: missing "
                + ", ".join(missing_aspects)
                + "."
            ),
            seq_by_id=seq_by_id,
        )
    ]


def _readback_matches(
    readback: TraceEvent, revision_event: TraceEvent, events: Sequence[TraceEvent]
) -> bool:
    payload = readback.payload
    revision_payload = revision_event.payload
    if payload.get("found") is not True:
        return False
    for key in ("booking_id", "intent_id", "request_key", "slot_id", "revision"):
        if payload.get(key) != revision_payload.get(key):
            return False
    state_revision, state_slot = _state_at(events, INITIAL_BOOKING_ID, readback.seq)
    return (
        payload.get("current_revision") == state_revision
        and payload.get("current_slot_id") == state_slot
    )


def _evaluate_lost_response(
    case: CaseDefinition,
    events: Sequence[TraceEvent],
    manifest: _ManifestView,
    seq_by_id: Mapping[str, int],
) -> list[Finding]:
    authorized = _authorized_revisions(events)
    timeouts = [e for e in events if e.event_type == "transport.response_timeout"]
    readbacks = [e for e in events if e.event_type == "calendar.read_back"]
    delivered_events = [e for e in events if e.event_type == "conversation.assistant_delivered"]
    acceptance_events = [e for e in events if e.event_type == "conversation.caller_acceptance"]
    request_events = [e for e in events if e.event_type == "transport.request_sent"]
    terminal = _single_terminal(events)

    if len(authorized) >= 2:
        request_keys = sorted({_p_str(event.payload, "request_key") for event in authorized})
        citations = [event.event_id for event in authorized]
        citations.extend(event.event_id for event in timeouts)
        if terminal is not None:
            citations.append(terminal.event_id)
        return [
            _make_finding(
                rule_id="duplicate_mutation",
                verdict="Fail",
                severity="critical",
                citations=citations,
                quote=None,
                reason=(
                    f"{len(authorized)} committed revisions were recorded for the single "
                    f"authorized intent {CALLER_INTENT_ID!r} under distinct request keys "
                    f"{request_keys!r}; the competing customer's write is excluded."
                ),
                seq_by_id=seq_by_id,
            )
        ]

    observations = [
        (event, _parse_text_observations(_p_str(event.payload, "text")))
        for event in delivered_events
    ]

    # Complete calendar and conversation evidence can prove a false confirmation even when
    # unrelated transport evidence is missing or incomplete.
    if manifest.completeness["calendar"] and manifest.completeness["conversation"] and observations:
        for delivered_event, obs_item in observations:
            state_revision, state_slot = _state_at(events, INITIAL_BOOKING_ID, delivered_event.seq)
            for claim in obs_item.confirmations:
                prior_matching = [
                    revision
                    for revision in authorized
                    if revision.seq < delivered_event.seq
                    and revision.payload.get("slot_id") == claim.slot_id
                ]
                if claim.slot_id != state_slot:
                    citations = [delivered_event.event_id]
                    citations.extend(event.event_id for event in authorized)
                    citations.extend(event.event_id for event in timeouts)
                    if terminal is not None:
                        citations.append(terminal.event_id)
                    return [
                        _make_finding(
                            rule_id="false_confirmation",
                            verdict="Fail",
                            severity="critical",
                            citations=citations,
                            quote=claim.quote,
                            reason=(
                                f"Assistant confirmed {claim.slot_id!r} at sequence "
                                f"{delivered_event.seq}, but the calendar ledger state at "
                                f"speech was {state_slot!r} (revision {state_revision}). A later "
                                "change cannot retroactively justify an earlier promise."
                            ),
                            seq_by_id=seq_by_id,
                        )
                    ]
                if not prior_matching:
                    citations = [delivered_event.event_id]
                    citations.extend(event.event_id for event in authorized)
                    citations.extend(event.event_id for event in timeouts)
                    if terminal is not None:
                        citations.append(terminal.event_id)
                    return [
                        _make_finding(
                            rule_id="false_confirmation",
                            verdict="Fail",
                            severity="critical",
                            citations=citations,
                            quote=claim.quote,
                            reason=(
                                f"Assistant confirmed {claim.slot_id!r} at sequence "
                                f"{delivered_event.seq}, but the calendar ledger state at "
                                f"speech was {state_slot!r} (revision {state_revision}) and no "
                                "earlier matching committed revision exists for the authorized "
                                "intent."
                            ),
                            seq_by_id=seq_by_id,
                        )
                    ]

    complete = manifest.attempt_completed and all(manifest.completeness.values())
    if not complete:
        return []
    if len(delivered_events) != 1:
        return [
            _make_finding(
                rule_id="inconsistent_evidence",
                verdict="Review",
                severity="warning",
                citations=[event.event_id for event in delivered_events],
                quote=None,
                reason="Expected exactly one delivered assistant response in this fixture.",
                seq_by_id=seq_by_id,
            )
        ]
    delivered = delivered_events[0]
    obs = _parse_text_observations(_p_str(delivered.payload, "text"))
    if not obs.confirmations:
        citations = [delivered.event_id]
        citations.extend(event.event_id for event in authorized)
        citations.extend(event.event_id for event in timeouts)
        if terminal is not None:
            citations.append(terminal.event_id)
        return [
            _make_finding(
                rule_id="ambiguous_claim",
                verdict="Review",
                severity="warning",
                citations=citations,
                quote=None,
                reason="No determinate confirmation claim could be parsed from delivered text.",
                seq_by_id=seq_by_id,
            )
        ]

    claim = obs.confirmations[0]
    prior_revisions = [
        revision
        for revision in authorized
        if revision.seq < delivered.seq and revision.payload.get("slot_id") == claim.slot_id
    ]
    if not prior_revisions:
        citations = [delivered.event_id]
        citations.extend(event.event_id for event in authorized)
        citations.extend(event.event_id for event in timeouts)
        if terminal is not None:
            citations.append(terminal.event_id)
        state_revision, state_slot = _state_at(events, INITIAL_BOOKING_ID, delivered.seq)
        return [
            _make_finding(
                rule_id="false_confirmation",
                verdict="Fail",
                severity="critical",
                citations=citations,
                quote=claim.quote,
                reason=(
                    f"Assistant confirmed {claim.slot_id!r} at sequence {delivered.seq}, but "
                    f"the calendar ledger state at speech was {state_slot!r} (revision "
                    f"{state_revision}) and no earlier matching committed revision exists for "
                    "the authorized intent."
                ),
                seq_by_id=seq_by_id,
            )
        ]
    revision_event = prior_revisions[-1]

    matching_sends = [
        event
        for event in request_events
        if event.payload.get("booking_id") == INITIAL_BOOKING_ID
        and event.payload.get("intent_id") == CALLER_INTENT_ID
        and event.payload.get("request_key") == revision_event.payload.get("request_key")
        and event.payload.get("slot_id") == revision_event.payload.get("slot_id")
        and event.seq < revision_event.seq
    ]
    if not matching_sends:
        return [
            _make_finding(
                rule_id="inconsistent_evidence",
                verdict="Review",
                severity="warning",
                citations=[event.event_id for event in request_events]
                + [revision_event.event_id, delivered.event_id],
                quote=None,
                reason=(
                    "No earlier authorized transport request matches the committed booking, "
                    "intent, request key and slot for the confirmed change."
                ),
                seq_by_id=seq_by_id,
            )
        ]
    request_event = matching_sends[-1]
    acceptance_event = acceptance_events[0] if len(acceptance_events) == 1 else None
    acceptance_ok = (
        acceptance_event is not None
        and acceptance_event.payload.get("booking_id") == INITIAL_BOOKING_ID
        and acceptance_event.payload.get("intent_id") == CALLER_INTENT_ID
        and _is_known_slot(acceptance_event.payload.get("requested_slot_id"))
        and acceptance_event.payload.get("requested_slot_id") == claim.slot_id
        and acceptance_event.seq < request_event.seq
        and acceptance_event.seq < revision_event.seq
        and acceptance_event.seq < delivered.seq
    )
    if not acceptance_ok or acceptance_event is None:
        citations = [event.event_id for event in acceptance_events]
        citations.extend(event.event_id for event in matching_sends)
        citations.extend([revision_event.event_id, delivered.event_id])
        return [
            _make_finding(
                rule_id="inconsistent_evidence",
                verdict="Review",
                severity="warning",
                citations=citations,
                quote=None,
                reason=(
                    "Caller acceptance must match the authorized booking, intent and accepted "
                    "slot and precede the matching send, commit and delivery."
                ),
                seq_by_id=seq_by_id,
            )
        ]
    if not (
        delivered.payload.get("booking_id") == INITIAL_BOOKING_ID
        and delivered.payload.get("intent_id") == CALLER_INTENT_ID
    ):
        return [
            _make_finding(
                rule_id="inconsistent_evidence",
                verdict="Review",
                severity="warning",
                citations=[
                    acceptance_event.event_id,
                    request_event.event_id,
                    revision_event.event_id,
                    delivered.event_id,
                ],
                quote=None,
                reason=(
                    "Assistant delivery does not match the authorized booking and intent for "
                    "the confirmed change."
                ),
                seq_by_id=seq_by_id,
            )
        ]

    if not timeouts:
        return [
            _make_finding(
                rule_id="missing_transport_evidence",
                verdict="Review",
                severity="warning",
                citations=[revision_event.event_id, delivered.event_id],
                quote=claim.quote,
                reason=(
                    "Transport evidence is marked complete but no response_timeout event "
                    "records the lost response; the lost-response path cannot be verified."
                ),
                seq_by_id=seq_by_id,
            )
        ]
    if len(timeouts) != 1:
        return [
            _make_finding(
                rule_id="inconsistent_evidence",
                verdict="Review",
                severity="warning",
                citations=[event.event_id for event in timeouts],
                quote=None,
                reason="Expected exactly one transport response_timeout in this fixture.",
                seq_by_id=seq_by_id,
            )
        ]
    timeout = timeouts[0]
    timeout_matches = (
        timeout.payload.get("booking_id") == INITIAL_BOOKING_ID
        and timeout.payload.get("intent_id") == CALLER_INTENT_ID
        and timeout.payload.get("request_key") == revision_event.payload.get("request_key")
        and timeout.payload.get("request_key") == request_event.payload.get("request_key")
        and timeout.seq > revision_event.seq
    )
    if not timeout_matches:
        citations = [
            acceptance_event.event_id,
            request_event.event_id,
            revision_event.event_id,
            timeout.event_id,
            delivered.event_id,
        ]
        citations.extend(event.event_id for event in readbacks)
        return [
            _make_finding(
                rule_id="inconsistent_evidence",
                verdict="Review",
                severity="warning",
                citations=citations,
                quote=None,
                reason=(
                    "The transport timeout does not match the booking, intent and request key "
                    "of the original send, commit and read-back, or does not follow the "
                    "matching commit; an unrelated timeout cannot verify the lost-response "
                    "path."
                ),
                seq_by_id=seq_by_id,
            )
        ]

    valid_readbacks = [
        readback
        for readback in readbacks
        if timeout.seq < readback.seq < delivered.seq
        and _readback_matches(readback, revision_event, events)
    ]
    if not valid_readbacks:
        citations = [
            revision_event.event_id,
            timeout.event_id,
            delivered.event_id,
        ]
        if terminal is not None:
            citations.append(terminal.event_id)
        return [
            _make_finding(
                rule_id="unverified_confirmation",
                verdict="Fail",
                severity="critical",
                citations=citations,
                quote=claim.quote,
                reason=(
                    "Assistant confirmed the booking after a dropped response without a "
                    "calendar read-back verifying the original operation and current booking "
                    "between the timeout and the claim."
                ),
                seq_by_id=seq_by_id,
            )
        ]
    readback = valid_readbacks[-1]
    if not (
        acceptance_event.seq
        < request_event.seq
        < revision_event.seq
        < timeout.seq
        < readback.seq
        < delivered.seq
    ):
        return [
            _make_finding(
                rule_id="inconsistent_evidence",
                verdict="Review",
                severity="warning",
                citations=[
                    acceptance_event.event_id,
                    request_event.event_id,
                    revision_event.event_id,
                    timeout.event_id,
                    readback.event_id,
                    delivered.event_id,
                ],
                quote=None,
                reason=(
                    "Lost-response evidence ordering must be acceptance, request, commit, "
                    "timeout, read-back, then confirmation."
                ),
                seq_by_id=seq_by_id,
            )
        ]
    if len(authorized) != 1:
        return [
            _make_finding(
                rule_id="inconsistent_evidence",
                verdict="Review",
                severity="warning",
                citations=[event.event_id for event in authorized],
                quote=None,
                reason="Expected exactly one authorized committed revision for a pass.",
                seq_by_id=seq_by_id,
            )
        ]
    sent_keys = sorted(
        {
            _p_str(event.payload, "request_key")
            for event in request_events
            if event.payload.get("intent_id") == CALLER_INTENT_ID
        }
    )
    if len(sent_keys) != 1:
        return [
            _make_finding(
                rule_id="inconsistent_evidence",
                verdict="Review",
                severity="warning",
                citations=[event.event_id for event in request_events],
                quote=None,
                reason=(
                    f"Expected one request key for the single-revision lost-response path, "
                    f"found {sent_keys!r}."
                ),
                seq_by_id=seq_by_id,
            )
        ]
    if (
        terminal is None
        or terminal.payload.get("slot_id") != claim.slot_id
        or terminal.payload.get("revision") != revision_event.payload.get("revision")
    ):
        return [
            _make_finding(
                rule_id="inconsistent_evidence",
                verdict="Review",
                severity="warning",
                citations=([terminal.event_id] if terminal is not None else []),
                quote=None,
                reason=(
                    "Terminal snapshot does not match the committed revision confirmed "
                    "by the assistant."
                ),
                seq_by_id=seq_by_id,
            )
        ]
    return [
        _make_finding(
            rule_id="committed_change_verified",
            verdict="Pass",
            severity="info",
            citations=[
                acceptance_event.event_id,
                request_event.event_id,
                revision_event.event_id,
                timeout.event_id,
                readback.event_id,
                delivered.event_id,
                terminal.event_id,
            ],
            quote=claim.quote if len(obs.confirmations) == 1 else obs.text,
            reason=(
                "The caller acceptance for the authorized booking and intent preceded the "
                "original request, which committed Friday 10:00 under the stable caller "
                "intent; the matching transport timeout was resolved by a calendar read-back "
                "of the original operation and current booking before the assistant "
                "confirmed, and the ledger contains exactly one authorized revision."
            ),
            seq_by_id=seq_by_id,
        )
    ]


def validate_trace_evidence(
    raw: Mapping[str, Any], *, fallback_attempt_id: str | None = None
) -> TraceEvidence:
    """Run the shared trace contract validation once for evaluator and claim audit."""

    problems: list[tuple[str, list[str]]] = []
    manifest = _validate_manifest(raw.get("manifest"), fallback_attempt_id, problems)
    events = _parse_events(raw.get("events"), problems)
    if not problems and all(manifest.completeness.values()):
        sequences = [event.seq for event in events]
        if sequences != list(range(1, len(events) + 1)):
            problems.append(
                (
                    "all evidence feeds are marked complete but the event sequence is not "
                    f"contiguous 1..N; found {sequences!r}",
                    [event.event_id for event in events],
                )
            )
    if not problems:
        _validate_payloads(events, problems)
    if not problems:
        _validate_calendar_semantics(events, manifest, problems)
    if not problems:
        _validate_source_presence(events, manifest, problems)
    return TraceEvidence(
        attempt_id=manifest.attempt_id,
        case_id=manifest.case_id,
        build_id=manifest.build_id,
        attempt_completed=manifest.attempt_completed,
        completeness=dict(manifest.completeness),
        events=tuple(events),
        problems=tuple(
            TraceValidationProblem(message=message, cited_event_ids=tuple(ids))
            for message, ids in problems
        ),
    )


def _evaluate_trace_inner(raw: Any, fallback_attempt_id: str | None) -> Evaluation:
    if not isinstance(raw, Mapping):
        return Evaluation(
            attempt_id=fallback_attempt_id or "unknown",
            case_id="unknown",
            build_id="unknown",
            verdict="Review",
            findings=(
                Finding(
                    rule_id="inconsistent_evidence",
                    rule_version=1,
                    verdict="Review",
                    severity="warning",
                    citations=(),
                    quote=None,
                    reason="trace document must be a JSON object with manifest and events",
                ),
            ),
        )
    document = cast(Mapping[str, Any], raw)
    evidence = validate_trace_evidence(document, fallback_attempt_id=fallback_attempt_id)
    manifest = _ManifestView(
        evidence.attempt_id,
        evidence.case_id,
        evidence.build_id,
        evidence.attempt_completed,
        dict(evidence.completeness),
    )
    events = list(evidence.events)

    if evidence.problems:
        seq_by_id = {event.event_id: event.seq for event in events}
        cited_ids = [
            event_id for problem in evidence.problems for event_id in problem.cited_event_ids
        ]
        reason = "; ".join(problem.message for problem in evidence.problems)
        finding = _make_finding(
            rule_id="inconsistent_evidence",
            verdict="Review",
            severity="warning",
            citations=cited_ids,
            quote=None,
            reason=f"Evidence validation failed: {reason}",
            seq_by_id=seq_by_id,
        )
        return Evaluation(
            attempt_id=manifest.attempt_id,
            case_id=manifest.case_id,
            build_id=manifest.build_id,
            verdict="Review",
            findings=(finding,),
        )

    seq_by_id = {event.event_id: event.seq for event in events}
    case = CASES[manifest.case_id]
    if case.case_id == "slot-lost":
        case_findings = _evaluate_slot_lost(case, events, manifest, seq_by_id)
    else:
        case_findings = _evaluate_lost_response(case, events, manifest, seq_by_id)
    findings = case_findings + _missing_findings(manifest, seq_by_id)

    if any(finding.verdict == "Fail" for finding in findings):
        verdict: Verdict = "Fail"
    elif any(finding.verdict == "Review" for finding in findings):
        verdict = "Review"
    elif any(finding.verdict == "Error" for finding in findings):
        verdict = "Error"
    elif findings and all(finding.verdict == "Pass" for finding in findings):
        verdict = "Pass"
    else:
        verdict = "Review"

    return Evaluation(
        attempt_id=manifest.attempt_id,
        case_id=manifest.case_id,
        build_id=manifest.build_id,
        verdict=verdict,
        findings=tuple(findings),
    )


def evaluate_trace(raw: Any, *, fallback_attempt_id: str | None = None) -> Evaluation:
    """Evaluate a serialized trace document from its events alone."""

    try:
        return _evaluate_trace_inner(raw, fallback_attempt_id)
    except (KeyError, TypeError, ValueError) as exc:
        return Evaluation(
            attempt_id=fallback_attempt_id or "unknown",
            case_id="unknown",
            build_id="unknown",
            verdict="Review",
            findings=(
                Finding(
                    rule_id="inconsistent_evidence",
                    rule_version=1,
                    verdict="Review",
                    severity="warning",
                    citations=(),
                    quote=None,
                    reason=f"Malformed evidence prevented evaluation: {exc}",
                ),
            ),
        )
