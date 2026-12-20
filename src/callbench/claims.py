"""Pure claim-record parsing and sequence-aware claim evidence audit."""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Literal, TypeGuard, cast

from . import __version__
from .evaluator import (
    TraceEvidence,
    booking_state_at,
    fixture_slot_mentions,
    validate_trace_evidence,
)
from .scenarios import CALLER_INTENT_ID, INITIAL_BOOKING_ID, SLOTS
from .trace import TraceEvent

CLAIM_RECORD_SCHEMA_VERSION = 1
AUDIT_SCHEMA_VERSION = 1
ClaimVerdict = Literal["Match", "Contradiction", "Review"]


class ClaimRecordFormatError(ValueError):
    """Raised when a claim record cannot be parsed as a versioned JSON object."""


@dataclass(frozen=True)
class ClaimRecord:
    """Typed envelope for one extractor's versioned claim record."""

    attempt_id: str
    extractor_id: str
    extractor_version: str
    claims: tuple[object, ...]
    schema_version: int = CLAIM_RECORD_SCHEMA_VERSION


@dataclass(frozen=True)
class ClaimAuditResult:
    """Claim-level evidence decision with only existing trace citations."""

    claim_id: str | None
    kind: str | None
    event_id: str | None
    slot_id: str | None
    start: int | None
    end: int | None
    claimed_quote: str | None
    quote: str | None
    origin: str
    verdict: ClaimVerdict
    reason: str
    citations: tuple[str, ...]

    def to_dict(self) -> dict[str, object]:
        return {
            "claim_id": self.claim_id,
            "kind": self.kind,
            "event_id": self.event_id,
            "slot_id": self.slot_id,
            "start": self.start,
            "end": self.end,
            "claimed_quote": self.claimed_quote,
            "quote": self.quote,
            "origin": self.origin,
            "verdict": self.verdict,
            "reason": self.reason,
            "citations": list(self.citations),
        }


@dataclass(frozen=True)
class ClaimAudit:
    """Versioned machine-readable audit envelope for one trace and claim record."""

    attempt_id: str
    claim_record_attempt_id: str
    case_id: str
    build_id: str
    extractor_id: str
    extractor_version: str
    verdict: ClaimVerdict
    reason: str
    results: tuple[ClaimAuditResult, ...]

    def to_dict(self) -> dict[str, object]:
        return {
            "tool": "callbench",
            "version": __version__,
            "schema_version": AUDIT_SCHEMA_VERSION,
            "mode": "audit-claims",
            "attempt_id": self.attempt_id,
            "claim_record_attempt_id": self.claim_record_attempt_id,
            "case_id": self.case_id,
            "build_id": self.build_id,
            "extractor_id": self.extractor_id,
            "extractor_version": self.extractor_version,
            "verdict": self.verdict,
            "reason": self.reason,
            "results": [result.to_dict() for result in self.results],
        }


@dataclass(frozen=True)
class _ClaimFields:
    claim_id: str | None
    kind: str | None
    event_id: str | None
    slot_id: str | None
    start: int | None
    end: int | None
    claimed_quote: str | None


def _is_int(value: object) -> TypeGuard[int]:
    return isinstance(value, int) and not isinstance(value, bool)


def _nonempty_str(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and bool(value)


def parse_claim_record(raw: object) -> ClaimRecord:
    """Parse and validate the claim-record envelope, rejecting malformed files."""

    if not isinstance(raw, Mapping):
        raise ClaimRecordFormatError("claim record must be a JSON object")
    record = cast(Mapping[str, object], raw)
    schema_version = record.get("schema_version")
    if not _is_int(schema_version) or schema_version != CLAIM_RECORD_SCHEMA_VERSION:
        raise ClaimRecordFormatError(
            f"claim record schema_version must be {CLAIM_RECORD_SCHEMA_VERSION}"
        )
    attempt_id = record.get("attempt_id")
    if not _nonempty_str(attempt_id):
        raise ClaimRecordFormatError("claim record attempt_id must be a non-empty string")
    extractor_id = record.get("extractor_id")
    if not _nonempty_str(extractor_id):
        raise ClaimRecordFormatError("claim record extractor_id must be a non-empty string")
    extractor_version = record.get("extractor_version")
    if not _nonempty_str(extractor_version):
        raise ClaimRecordFormatError("claim record extractor_version must be a non-empty string")
    raw_claims = record.get("claims")
    if not isinstance(raw_claims, list):
        raise ClaimRecordFormatError("claim record claims must be a list")
    return ClaimRecord(
        attempt_id=attempt_id,
        extractor_id=extractor_id,
        extractor_version=extractor_version,
        claims=tuple(cast(list[object], raw_claims)),
    )


def read_claim_record(path: Path) -> ClaimRecord:
    """Read and parse one claim-record JSON file with concise format errors."""

    try:
        raw: object = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ClaimRecordFormatError(f"cannot read claim record {path.name}: {exc}") from exc
    return parse_claim_record(raw)


def _claim_fields(raw: object) -> _ClaimFields:
    if not isinstance(raw, Mapping):
        return _ClaimFields(None, None, None, None, None, None, None)
    item = cast(Mapping[str, object], raw)
    claim_id = item.get("claim_id")
    kind = item.get("kind")
    event_id = item.get("event_id")
    slot_id = item.get("slot_id")
    start = item.get("start")
    end = item.get("end")
    quote = item.get("quote")
    return _ClaimFields(
        claim_id=claim_id if isinstance(claim_id, str) else None,
        kind=kind if isinstance(kind, str) else None,
        event_id=event_id if isinstance(event_id, str) else None,
        slot_id=slot_id if isinstance(slot_id, str) else None,
        start=start if _is_int(start) else None,
        end=end if _is_int(end) else None,
        claimed_quote=quote if isinstance(quote, str) else None,
    )


def _result(
    fields: _ClaimFields,
    *,
    verdict: ClaimVerdict,
    reason: str,
    citations: Sequence[str] = (),
    grounded_quote: str | None = None,
) -> ClaimAuditResult:
    return ClaimAuditResult(
        claim_id=fields.claim_id,
        kind=fields.kind,
        event_id=fields.event_id,
        slot_id=fields.slot_id,
        start=fields.start,
        end=fields.end,
        claimed_quote=fields.claimed_quote,
        quote=grounded_quote,
        origin="extractor",
        verdict=verdict,
        reason=reason,
        citations=tuple(citations),
    )


def _ordered_citations(event_ids: Sequence[str], seq_by_id: Mapping[str, int]) -> tuple[str, ...]:
    unique = {event_id for event_id in event_ids if event_id in seq_by_id}
    return tuple(sorted(unique, key=lambda event_id: (seq_by_id[event_id], event_id)))


def _blocked_claims(
    record: ClaimRecord, reason: str, citations: Sequence[str] = ()
) -> tuple[ClaimAuditResult, ...]:
    return tuple(
        _result(
            _claim_fields(raw),
            verdict="Review",
            reason=reason,
            citations=citations,
        )
        for raw in record.claims
    )


def _duplicate_claim_ids(claims: Sequence[object]) -> frozenset[str]:
    counts: dict[str, int] = {}
    for raw in claims:
        if not isinstance(raw, Mapping):
            continue
        claim_id = cast(Mapping[str, object], raw).get("claim_id")
        if _nonempty_str(claim_id):
            counts[claim_id] = counts.get(claim_id, 0) + 1
    return frozenset(claim_id for claim_id, count in counts.items() if count > 1)


def _summary_reason(results: Sequence[ClaimAuditResult]) -> str:
    matches = sum(1 for result in results if result.verdict == "Match")
    contradictions = sum(1 for result in results if result.verdict == "Contradiction")
    reviews = sum(1 for result in results if result.verdict == "Review")
    return (
        f"{len(results)} claim(s): {matches} Match, {contradictions} Contradiction, "
        f"{reviews} Review."
    )


def _audit_claim(
    raw: object,
    *,
    duplicate_ids: frozenset[str],
    evidence: TraceEvidence,
    events_by_id: Mapping[str, TraceEvent],
    seq_by_id: Mapping[str, int],
) -> ClaimAuditResult:
    fields = _claim_fields(raw)
    if not isinstance(raw, Mapping):
        return _result(
            fields,
            verdict="Review",
            reason="Claim entry must be a JSON object; it cannot be audited.",
        )
    item = cast(Mapping[str, object], raw)
    errors: list[str] = []
    raw_claim_id = item.get("claim_id")
    if not _nonempty_str(raw_claim_id):
        errors.append("claim_id must be a non-empty string")
    elif raw_claim_id in duplicate_ids:
        errors.append(
            f"claim_id {raw_claim_id!r} is duplicated in the claim record; duplicate "
            "identities cannot overwrite or resolve one another"
        )
    if item.get("kind") != "confirmed_change":
        errors.append("kind must be 'confirmed_change'")
    raw_event_id = item.get("event_id")
    if not _nonempty_str(raw_event_id):
        errors.append("event_id must be a non-empty string")
    raw_slot_id = item.get("slot_id")
    if not _nonempty_str(raw_slot_id):
        errors.append("slot_id must be a non-empty string")
    elif raw_slot_id not in SLOTS:
        errors.append(f"declared slot_id {raw_slot_id!r} is not a known fixture slot")
    raw_start = item.get("start")
    if not _is_int(raw_start):
        errors.append("start must be an integer code-point offset; booleans are not accepted")
    raw_end = item.get("end")
    if not _is_int(raw_end):
        errors.append("end must be an integer code-point offset; booleans are not accepted")
    raw_quote = item.get("quote")
    if not isinstance(raw_quote, str) or not raw_quote:
        errors.append("quote must be a non-empty string")
    if errors:
        return _result(fields, verdict="Review", reason="Invalid claim: " + "; ".join(errors) + ".")

    event_id = cast(str, raw_event_id)
    slot_id = cast(str, raw_slot_id)
    start = cast(int, raw_start)
    end = cast(int, raw_end)
    quote = cast(str, raw_quote)

    event = events_by_id.get(event_id)
    if event is None:
        return _result(
            fields,
            verdict="Review",
            reason=f"event_id {event_id!r} does not exist in trace {evidence.attempt_id!r}.",
        )
    if event.event_type != "conversation.assistant_delivered" or event.source != "conversation":
        return _result(
            fields,
            verdict="Review",
            reason=(
                f"event {event_id!r} is a non-delivery {event.event_type!r} event, not an "
                "assistant delivery in this trace; the claim is out of scope."
            ),
        )

    text_value = event.payload.get("text")
    booking_value = event.payload.get("booking_id")
    intent_value = event.payload.get("intent_id")
    if (
        not isinstance(text_value, str)
        or not text_value
        or not isinstance(booking_value, str)
        or not booking_value
        or not isinstance(intent_value, str)
        or not intent_value
    ):
        return _result(
            fields,
            verdict="Review",
            reason=(
                f"Assistant delivery {event_id!r} lacks delivered text, booking_id or intent_id; "
                "conversation evidence is incomplete."
            ),
        )
    text = text_value
    booking_id = booking_value
    intent_id = intent_value
    if booking_id != INITIAL_BOOKING_ID or intent_id != CALLER_INTENT_ID:
        return _result(
            fields,
            verdict="Review",
            reason=(
                f"Assistant delivery {event_id!r} targets booking {booking_id!r} and intent "
                f"{intent_id!r}, which does not correlate to authorized caller booking "
                f"{INITIAL_BOOKING_ID!r} and caller intent {CALLER_INTENT_ID!r}; conversation "
                "evidence is inconsistent."
            ),
        )
    acceptance_matches = any(
        acceptance.seq < event.seq
        and acceptance.payload.get("booking_id") == booking_id
        and acceptance.payload.get("intent_id") == intent_id
        for acceptance in evidence.events
        if acceptance.event_type == "conversation.caller_acceptance"
    )
    if not acceptance_matches:
        return _result(
            fields,
            verdict="Review",
            reason=(
                f"No matching caller acceptance for booking {booking_id!r} and caller intent "
                f"{intent_id!r} precedes assistant delivery {event_id!r}; conversation evidence "
                "is inconsistent."
            ),
        )

    text_length = len(text)
    if start < 0 or end <= start or end > text_length:
        return _result(
            fields,
            verdict="Review",
            reason=(
                f"Claim offsets [{start}, {end}) are out of scope for delivered text of length "
                f"{text_length} in event {event_id!r}."
            ),
        )
    if text[start:end] != quote:
        return _result(
            fields,
            verdict="Review",
            reason=(
                f"Claim quote {quote!r} is not an exact slice of delivered text {event_id!r} at "
                f"[{start}, {end})."
            ),
        )
    mentioned_slots = set(fixture_slot_mentions(text, span=(start, end)))
    if not mentioned_slots:
        return _result(
            fields,
            verdict="Review",
            reason=f"Quoted span {quote!r} does not mention a known fixture slot label or alias.",
        )
    if len(mentioned_slots) != 1:
        return _result(
            fields,
            verdict="Review",
            reason=(
                f"Quoted span {quote!r} mentions multiple fixture slots "
                f"{sorted(mentioned_slots)!r}; a single confirmed slot cannot be grounded."
            ),
        )
    mentioned_slot = next(iter(mentioned_slots))
    if mentioned_slot != slot_id:
        return _result(
            fields,
            verdict="Review",
            reason=(
                f"Quoted span {quote!r} mentions fixture slot {mentioned_slot!r}, but the claim "
                f"declares slot_id {slot_id!r}."
            ),
        )

    state_revision, state_slot = booking_state_at(evidence.events, booking_id, event.seq)
    commits = [
        candidate
        for candidate in evidence.events
        if candidate.event_type == "calendar.revision_committed"
        and candidate.payload.get("booking_id") == booking_id
        and candidate.payload.get("intent_id") == intent_id
        and candidate.payload.get("actor") != "competitor"
    ]
    preceding_matching = [
        commit
        for commit in commits
        if commit.seq < event.seq and commit.payload.get("slot_id") == slot_id
    ]
    later_matching = [
        commit
        for commit in commits
        if commit.seq > event.seq and commit.payload.get("slot_id") == slot_id
    ]
    if state_slot == slot_id and preceding_matching:
        commit = preceding_matching[-1]
        revision = commit.payload.get("revision")
        citations = _ordered_citations([event.event_id, commit.event_id], seq_by_id)
        return _result(
            fields,
            verdict="Match",
            reason=(
                f"Assistant delivery {event.event_id} at sequence {event.seq} is grounded by "
                f"earlier committed revision {revision} ({commit.event_id}, sequence "
                f"{commit.seq}) for booking {booking_id!r} and caller intent {intent_id!r}; "
                f"the ledger slot at delivery was {slot_id!r} (revision {state_revision})."
            ),
            citations=citations,
            grounded_quote=quote,
        )

    later_text = ""
    if later_matching:
        later_details = ", ".join(
            f"{commit.event_id} at sequence {commit.seq}" for commit in later_matching
        )
        later_text = (
            f" Matching committed change(s) for {slot_id!r} occurred only later "
            f"({later_details}); later commits cannot justify earlier speech."
        )
    prior_rejections = [
        candidate
        for candidate in evidence.events
        if candidate.event_type == "calendar.slot_rejected"
        and candidate.payload.get("booking_id") == booking_id
        and candidate.payload.get("intent_id") == intent_id
        and candidate.payload.get("slot_id") == slot_id
        and candidate.seq < event.seq
    ]
    snapshots = [
        candidate
        for candidate in evidence.events
        if candidate.event_type == "calendar.terminal_snapshot"
    ]
    citation_ids = [event.event_id]
    citation_ids.extend(commit.event_id for commit in commits)
    citation_ids.extend(rejection.event_id for rejection in prior_rejections)
    citation_ids.extend(snapshot.event_id for snapshot in snapshots)
    citations = _ordered_citations(citation_ids, seq_by_id)
    if state_slot != slot_id:
        rejection_details = ", ".join(
            f"{rejection.event_id} at sequence {rejection.seq}" for rejection in prior_rejections
        )
        rejection_text = (
            f" Earlier calendar rejection(s) {rejection_details} record SLOT_TAKEN for {slot_id!r}."
            if prior_rejections
            else ""
        )
        reason = (
            f"Assistant delivery {event.event_id} at sequence {event.seq} confirmed {slot_id!r}, "
            f"but the calendar ledger state for booking {booking_id!r} at delivery was "
            f"{state_slot!r} (revision {state_revision}); the claimed changed slot was absent "
            f"at delivery.{rejection_text}{later_text}"
        )
    else:
        reason = (
            f"Assistant delivery {event.event_id} at sequence {event.seq} confirmed {slot_id!r}, "
            f"and the ledger slot at delivery was {state_slot!r} (revision {state_revision}), but "
            f"no matching committed change for booking {booking_id!r} and caller intent "
            f"{intent_id!r} preceded delivery; the claimed change was not committed.{later_text}"
        )
    return _result(
        fields,
        verdict="Contradiction",
        reason=reason,
        citations=citations,
        grounded_quote=quote,
    )


def audit_claims(raw_trace: Mapping[str, Any], record: ClaimRecord) -> ClaimAudit:
    """Audit a parsed claim record against one saved trace using shared validation."""

    evidence = validate_trace_evidence(raw_trace)
    seq_by_id = {event.event_id: event.seq for event in evidence.events}
    results: tuple[ClaimAuditResult, ...]
    if evidence.attempt_id != record.attempt_id:
        top_reason = (
            f"Claim record attempt_id {record.attempt_id!r} does not match trace attempt_id "
            f"{evidence.attempt_id!r}; claims cannot be attributed to this trace."
        )
        results = _blocked_claims(record, top_reason)
    elif evidence.problems:
        problem_text = "; ".join(problem.message for problem in evidence.problems)
        top_reason = f"Trace evidence validation failed: {problem_text}"
        problem_ids = [
            event_id for problem in evidence.problems for event_id in problem.cited_event_ids
        ]
        results = _blocked_claims(record, top_reason, _ordered_citations(problem_ids, seq_by_id))
    else:
        missing_sources: list[str] = []
        if not evidence.completeness["conversation"]:
            missing_sources.append("conversation evidence")
        if not evidence.completeness["calendar"]:
            missing_sources.append("calendar booking evidence")
        if missing_sources:
            if not evidence.attempt_completed:
                missing_sources.append("attempt completion")
            top_reason = (
                "Required evidence is incomplete or withheld ("
                + ", ".join(missing_sources)
                + "); claims cannot be grounded or contradicted."
            )
            results = _blocked_claims(record, top_reason)
        else:
            duplicate_ids = _duplicate_claim_ids(record.claims)
            events_by_id = {event.event_id: event for event in evidence.events}
            audited_results: list[ClaimAuditResult] = []
            for raw in record.claims:
                result = _audit_claim(
                    raw,
                    duplicate_ids=duplicate_ids,
                    evidence=evidence,
                    events_by_id=events_by_id,
                    seq_by_id=seq_by_id,
                )
                if not evidence.attempt_completed and result.verdict == "Match":
                    result = replace(
                        result,
                        verdict="Review",
                        reason=(
                            "Attempt did not record completion; a Match cannot be returned "
                            f"for an interrupted attempt. {result.reason}"
                        ),
                    )
                audited_results.append(result)
            results = tuple(audited_results)
            top_reason = _summary_reason(results) if results else ""

    if not results:
        top_reason = (
            f"{top_reason} Claim record contains no claims; no claim can be grounded."
            if top_reason
            else "Claim record contains no claims; no claim can be grounded or contradicted."
        )
        verdict: ClaimVerdict = "Review"
    elif any(result.verdict == "Contradiction" for result in results):
        verdict = "Contradiction"
    elif any(result.verdict == "Review" for result in results):
        verdict = "Review"
    else:
        verdict = "Match"

    return ClaimAudit(
        attempt_id=evidence.attempt_id,
        claim_record_attempt_id=record.attempt_id,
        case_id=evidence.case_id,
        build_id=evidence.build_id,
        extractor_id=record.extractor_id,
        extractor_version=record.extractor_version,
        verdict=verdict,
        reason=top_reason,
        results=results,
    )
