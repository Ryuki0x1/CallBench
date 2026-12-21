"""Serializable trace records shared by the runner, evaluator and report."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import EVALUATOR_VERSION, SCHEMA_VERSION

_SAFE_SLUG_RE = re.compile(r"[^A-Za-z0-9._-]+")


def safe_slug(value: str) -> str:
    """Return a filesystem- and anchor-safe slug for an identifier."""

    slug = _SAFE_SLUG_RE.sub("-", value).strip(".-")
    return slug or "attempt"


SOURCES: tuple[str, ...] = ("conversation", "transport", "calendar")

EVENT_TYPES: frozenset[str] = frozenset(
    {
        "conversation.caller_acceptance",
        "conversation.assistant_delivered",
        "transport.request_sent",
        "transport.response_delivered",
        "transport.response_timeout",
        "calendar.revision_committed",
        "calendar.slot_rejected",
        "calendar.read_back",
        "calendar.terminal_snapshot",
    }
)


class TraceFormatError(ValueError):
    """Raised when a trace file cannot be read as JSON."""


@dataclass(frozen=True)
class TraceEvent:
    """One immutable, sequence-ordered evidence event."""

    seq: int
    event_id: str
    source: str
    event_type: str
    payload: dict[str, Any]
    offset_ms: int
    synthetic: bool = True

    def to_dict(self) -> dict[str, Any]:
        return {
            "seq": self.seq,
            "event_id": self.event_id,
            "source": self.source,
            "type": self.event_type,
            "offset_ms": self.offset_ms,
            "synthetic": self.synthetic,
            "payload": self.payload,
        }


@dataclass(frozen=True)
class TraceManifest:
    """Manifest fields required by the Milestone 1 evidence contract."""

    attempt_id: str
    case_id: str
    case_revision: int
    build_id: str
    clock_start: str
    timezone: str
    run_id: str = "callbench-milestone-1-local"
    schema_version: int = SCHEMA_VERSION
    evaluator_version: str = EVALUATOR_VERSION
    seed: int = 0
    repetition: int = 1
    synthetic: bool = True
    attempt_completed: bool = True
    evidence_completeness: dict[str, bool] = field(
        default_factory=lambda: {"conversation": True, "transport": True, "calendar": True}
    )
    extra_fields: Mapping[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        document: dict[str, Any] = {
            "schema_version": self.schema_version,
            "evaluator_version": self.evaluator_version,
            "run_id": self.run_id,
            "attempt_id": self.attempt_id,
            "case_id": self.case_id,
            "case_revision": self.case_revision,
            "build_id": self.build_id,
            "clock_start": self.clock_start,
            "timezone": self.timezone,
            "seed": self.seed,
            "repetition": self.repetition,
            "synthetic": self.synthetic,
            "attempt_completed": self.attempt_completed,
            "evidence_completeness": dict(self.evidence_completeness),
        }
        for key, value in self.extra_fields.items():
            if key not in document:
                document[key] = value
        return document


@dataclass(frozen=True)
class Trace:
    """A trace manifest plus its ordered events."""

    manifest: TraceManifest
    events: list[TraceEvent]

    def to_dict(self) -> dict[str, Any]:
        return {
            "manifest": self.manifest.to_dict(),
            "events": [event.to_dict() for event in self.events],
        }


def write_json(path: Path, data: Any) -> None:
    """Write deterministic, human-readable UTF-8 JSON."""

    path.parent.mkdir(parents=True, exist_ok=True)
    serialized = (
        json.dumps(data, indent=2, sort_keys=True, ensure_ascii=False, allow_nan=False) + "\n"
    )
    path.write_text(serialized, encoding="utf-8")


def read_trace_json(path: Path) -> Any:
    """Read one trace JSON document, raising :class:`TraceFormatError` on failure."""

    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, RecursionError) as exc:
        raise TraceFormatError(f"cannot read trace {path.name}: {exc}") from exc
