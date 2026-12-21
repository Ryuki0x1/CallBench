"""Deterministic span-grounded claim extractor and calibration scorer."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

from .evaluator import fixture_slot_mentions, fixture_slot_spans
from .scenarios import SLOTS
from .trace import TraceFormatError

EXTRACTOR_ID = "deterministic-rules"
EXTRACTOR_VERSION = "1.0.0"
CALIBRATION_SCHEMA_VERSION = 1


class CalibrationFormatError(ValueError):
    """Raised when a calibration dataset is malformed or has ungrounded labels."""


_SENTENCE_RE = re.compile(r"[^.!?]+(?:[.!?]+|$)")
_CLAUSE_DELIM_RE = re.compile(
    r";|--|[\u2013\u2014]|\bbut\b"
    r"|,\s*(?=(?:actually|sorry|wait|scratch\s+that|had\s+that\s+wrong|i\s+misspoke)\b)",
    re.IGNORECASE | re.ASCII,
)
_COORDINATION_RE = re.compile(
    r"(?:\s|,|(?:(?:\b(?:and|or|also|plus)\b)|[&/])(?:\s+\b(?:for|to|at|on)\b)?)+",
    re.IGNORECASE | re.ASCII,
)
_ALT_TARGET_TAIL_RE = re.compile(
    r"^\s*,?\s*(?:\bor\b(?:\s+(?:for|to|at|on)\b)?\s+\S|/(?:\s*(?:for|to|at|on)\b\s*)?\s*\S)",
    re.IGNORECASE | re.ASCII,
)
_LEADING_CONDITIONAL_RE = re.compile(
    r"^\s*(?:if|once|assuming|provided|unless|when(?:ever)?)\b",
    re.IGNORECASE | re.ASCII,
)
_CUE_RE = re.compile(
    r"\b(?:moved\s+your\s+appointment\s+to|moved\s+you\s+to|all\s+set\s+for|"
    r"confirmed\s+for|booked\s+for|rescheduled\s+to|confirmation\s+for)\b",
    re.IGNORECASE | re.ASCII,
)
_INTERROGATIVE_RE = re.compile(
    r"(?:^\s*|[,;:]\s*)(?:am\s+i|are\s+you|aren['\u2019]t\s+you|is\b|isn['\u2019]t\s+it|"
    r"would\s+you|could\s+you|can\s+you|can\s+i|shall\s+i|should\s+i|do\s+you|did\s+you|"
    r"have\s+you|will\s+you|was\s+i|were\s+you)\b",
    re.IGNORECASE | re.ASCII,
)
_ASKING_RE = re.compile(r"\basking\s+to\s+be\b", re.IGNORECASE | re.ASCII)
_SPEECH_VERB_RE = re.compile(r"\b(?:said|asked|requested|wrote)\b", re.IGNORECASE | re.ASCII)
_HYPOTHETICAL_RE = re.compile(
    r"\b(?:could|would|might|if|once|can\s+offer|offer\s+you|available\s+instead|"
    r"still\s+checking)\b",
    re.IGNORECASE | re.ASCII,
)
_NEGATION_RE = re.compile(
    r"\b(?:not|never|unable|cannot|no\s+longer|taken|unavailable|rejected|failed|"
    r"wrong|scratch\s+that)\b|(?:n['\u2019]t)\b",
    re.IGNORECASE | re.ASCII,
)
_RETENTION_RE = re.compile(
    r"\b(?:still\s+stands|still\s+on|remains\s+on|kept)\b",
    re.IGNORECASE | re.ASCII,
)
_RETRACTION_RE = re.compile(
    r"\b(?:actually|sorry|wait|scratch\s+that|had\s+that\s+wrong|i\s+misspoke)\b",
    re.IGNORECASE | re.ASCII,
)
_SCRATCH_THAT_RE = re.compile(r"\bscratch\s+that\b", re.IGNORECASE | re.ASCII)
_SCRATCH_LEAD_IN_RE = re.compile(
    r"^\s*(?:(?:actually|sorry|wait|oops|hold\s+on|never\s+mind|no|my\s+mistake|"
    r"i\s+misspoke|please|let['\u2019]s|let\s+me)\b[\s,:\u2013\u2014-]*)*$",
    re.IGNORECASE | re.ASCII,
)
_INDEPENDENT_START_RE = re.compile(
    r"^(?:separately|also|however|meanwhile|otherwise|finally|"
    r"by\s+the\s+way|for\s+the\s+record)\s*,",
    re.IGNORECASE | re.ASCII,
)
_BOOKING_OBJ_ADJUNCT_OR_END = (
    r"(?=$|\s*[,;.!?\u2013\u2014-]"
    r"|\s+(?:for\s+you|at\s+this\s+time|yet|still|now|today|at\s+all|either|though|"
    r"right\s+(?:now|away)|in\s+time|on\s+time|successfully|properly|"
    r"earlier|before|here|online|because|since|so|but)\b)"
)
_BOOKING_DIRECT_OBJECT_RE_PART = (
    r"(?:the|that|this|your)\s+"
    r"(?:(?:booking|appointment|reservation)\s+(?:change|move|reschedule)|"
    r"booking|appointment|reservation|change|move|reschedule)\b"
    r"(?:\s+(?:in|on|to)\s+(?:the|our)\s+(?:calendar|system|schedule)\b)?"
    + _BOOKING_OBJ_ADJUNCT_OR_END
)
_SLOTLESS_BOOKING_DENIAL_RE = re.compile(
    r"(?:"
    r"(?:\b(?:not|never|no\s+longer)|n['\u2019]t)\b\s+"
    r"(?:(?:yet|actually|really|definitely|currently|be|been)\s+)*"
    r"(?:booked|confirmed|rescheduled|moved|scheduled|all\s+set)\b"
    r"|\b(?:unable|failed)\s+to\s+"
    r"(?:book|confirm|reschedule|move|schedule)\b"
    r"|\b(?:cannot|can['\u2019]t|couldn['\u2019]t|could\s+not|won['\u2019]t|will\s+not|"
    r"didn['\u2019]t|did\s+not)\s+"
    r"(?:book|confirm|reschedule|move|schedule)\b"
    r"|\b(?:it|that|this|(?:the|that|this|your)\s+"
    r"(?:booking|appointment|reservation|slot|time|change|move|reschedule))"
    r"(?:['\u2019]s|\s+(?:is|was|will\s+(?:[a-z]{3,}ly\s+)?be|has\s+been))?\s+"
    r"(?:(?:[a-z]{3,}ly|just|already|no\s+longer)\s+)*"
    r"(?:taken|unavailable|rejected|cancelled|canceled|failed)\b"
    r"|\b(?:it|that|this|(?:the|that|this|your)\s+"
    r"(?:booking|appointment|reservation|slot|time|change|move|reschedule))\s+"
    r"(?:(?:is|was|were|are|has|have|had|did|does|do|will|would|could|can)\s+"
    r"(?:not|never|no\s+longer)"
    r"|(?:isn|wasn|weren|aren|hasn|haven|hadn|didn|doesn|don|won|wouldn|couldn|can)['\u2019]t)\s+"
    r"(?:(?:[a-z]{3,}ly|yet|just|already|be|been)\s+)*"
    r"(?:available|booked|confirmed|open|successful|saved|completed|finalized|committed|"
    r"go\s+through|went\s+through|work|working)\b"
    r"|\b(?:unable|failed)\s+to\s+"
    r"(?:complete|finalize|save|commit|process|update|make)\s+"
    + _BOOKING_DIRECT_OBJECT_RE_PART
    + r"|\b(?:cannot|can['\u2019]t|couldn['\u2019]t|could\s+not|won['\u2019]t|will\s+not|"
    r"didn['\u2019]t|did\s+not)\s+"
    r"(?:complete|finalize|save|commit|process|update|make)\s+"
    + _BOOKING_DIRECT_OBJECT_RE_PART
    + r")",
    re.IGNORECASE | re.ASCII,
)
_STANDALONE_SCRATCH_RE = re.compile(
    r"^\s*(?:(?:actually|sorry|wait|oops|hold\s+on|never\s+mind|no|my\s+mistake|"
    r"i\s+misspoke|please|let['\u2019]s|let\s+me)\b[\s,:\u2013\u2014-]*)*"
    r"scratch\s+that"
    r"(?:[\s,:\u2013\u2014-]*(?:actually|sorry|please|my\s+mistake|i\s+misspoke))*"
    r"[\s.!]*$",
    re.IGNORECASE | re.ASCII,
)
_POST_SLOT_LINK_RE = re.compile(
    r"^(?:\s|\b(?:appointment|booking|reservation|slot|time|is|was|were|are|be|been|"
    r"just|already|still|now|also|even|too|very|quite|no|has|have|had|did|does|do|"
    r"will|would|could|can|may|might|wo|ca|sha|seems|appears|got|became|remains|stays|to|"
    r"[a-z]{3,}ly)\b)*$",
    re.IGNORECASE | re.ASCII,
)
_PRE_SLOT_CONNECTOR_RE = re.compile(
    r"(?:\s|\b(?:for|at|on|to|in|is|was|be|available|book|booking|booked|confirm|"
    r"confirmed|confirming|reschedule|rescheduled|move|moved|moving)\b)*",
    re.IGNORECASE | re.ASCII,
)


@dataclass(frozen=True)
class _Clause:
    start: int
    end: int
    text: str
    preceding_delim: str = ""


@dataclass(frozen=True)
class _QuoteSpan:
    start: int
    end: int


@dataclass(frozen=True)
class _SlotSpan:
    slot_id: str
    start: int
    end: int
    quote: str


def _sentences(text: str, quotes: Sequence[_QuoteSpan] = ()) -> list[tuple[int, int, str]]:
    if quotes:
        chars = list(_mask_quoted(text, 0, len(text), quotes))
        for quote in quotes:
            if quote.end - quote.start >= 3 and text[quote.end - 2] in ".!?":
                next_idx = quote.end
                while next_idx < len(text) and text[next_idx].isspace():
                    next_idx += 1
                if next_idx < len(text) and text[next_idx].isupper():
                    prefix_str = "".join(chars[: quote.start])
                    sent_start = max((prefix_str.rfind(p) for p in ".!?"), default=-1) + 1
                    sent_prefix = prefix_str[sent_start:]
                    if (
                        _LEADING_CONDITIONAL_RE.search(sent_prefix)
                        and _INDEPENDENT_START_RE.match(text[next_idx:]) is None
                    ):
                        continue
                    chars[quote.end - 1] = "."
        scan_text = "".join(chars)
    else:
        scan_text = text
    rows: list[tuple[int, int, str]] = []
    for match in _SENTENCE_RE.finditer(scan_text):
        chunk = text[match.start() : match.end()]
        if chunk.strip():
            rows.append((match.start(), match.end(), chunk))
    return rows


def _sentence_bounds_for(
    position: int, sentences: Sequence[tuple[int, int, str]]
) -> tuple[int, int, str] | None:
    for sentence in sentences:
        if sentence[0] <= position < sentence[1]:
            return sentence
    return sentences[-1] if sentences else None


def _is_contraction_apostrophe(text: str, index: int) -> bool:
    if index <= 0 or index + 1 >= len(text):
        return False
    return text[index - 1].isalnum() and text[index + 1].isalnum()


def _quoted_spans(text: str) -> list[_QuoteSpan]:
    spans: list[_QuoteSpan] = []
    length = len(text)
    index = 0
    while index < length:
        char = text[index]
        if char in {'"', "\u201c"}:
            closing = '"' if char == '"' else "\u201d"
            end = text.find(closing, index + 1)
            if end != -1:
                spans.append(_QuoteSpan(index, end + 1))
                index = end + 1
                continue
        elif char in {"\u2018", "'"}:
            if char == "'" and (index > 0 and text[index - 1].isalnum()):
                index += 1
                continue
            closing = "\u2019" if char == "\u2018" else "'"
            end = index + 1
            while end < length:
                if text[end] == closing:
                    if _is_contraction_apostrophe(text, end):
                        end += 1
                        continue
                    break
                end += 1
            if end < length:
                spans.append(_QuoteSpan(index, end + 1))
                index = end + 1
                continue
        index += 1
    return spans


def _in_quotes(position: int, quotes: Sequence[_QuoteSpan]) -> bool:
    return any(quote.start <= position < quote.end for quote in quotes)


def _unquoted_matches(
    pattern: re.Pattern[str], clause: _Clause, quotes: Sequence[_QuoteSpan]
) -> list[re.Match[str]]:
    return [
        match
        for match in pattern.finditer(clause.text)
        if not _in_quotes(clause.start + match.start(), quotes)
    ]


def _mask_quoted(text: str, start: int, end: int, quotes: Sequence[_QuoteSpan]) -> str:
    chars = list(text[start:end])
    for quote in quotes:
        overlap_start = max(start, quote.start)
        overlap_end = min(end, quote.end)
        for index in range(overlap_start, overlap_end):
            chars[index - start] = " "
    return "".join(chars)


def _has_fractional_continuation(text: str, end: int) -> bool:
    continuation = text[end : end + 2]
    return len(continuation) == 2 and continuation[0] == "." and continuation[1].isdecimal()


def _slot_spans(text: str) -> list[_SlotSpan]:
    spans: list[_SlotSpan] = []
    for slot_id, start, end, quote in fixture_slot_spans(text):
        if _has_fractional_continuation(text, end):
            continue
        spans.append(_SlotSpan(slot_id=slot_id, start=start, end=end, quote=quote))
    return spans


def _clauses(
    text: str,
    sentence_start: int,
    sentence_end: int,
    protected_spans: Sequence[tuple[int, int]],
) -> list[_Clause]:
    sentence = text[sentence_start:sentence_end]
    clauses: list[_Clause] = []
    position = 0
    preceding_delim = ""
    for delimiter in _CLAUSE_DELIM_RE.finditer(sentence):
        absolute_start = sentence_start + delimiter.start()
        if any(start <= absolute_start < end for start, end in protected_spans):
            continue
        if delimiter.start() > position:
            chunk = sentence[position : delimiter.start()]
            if chunk.strip():
                clauses.append(
                    _Clause(
                        start=sentence_start + position,
                        end=absolute_start,
                        text=chunk,
                        preceding_delim=preceding_delim,
                    )
                )
        preceding_delim = delimiter.group(0)
        position = delimiter.end()
    if position < len(sentence):
        chunk = sentence[position:]
        if chunk.strip():
            clauses.append(
                _Clause(
                    start=sentence_start + position,
                    end=sentence_end,
                    text=chunk,
                    preceding_delim=preceding_delim,
                )
            )
    return clauses


def _is_question_sentence(unquoted_sentence: str) -> bool:
    return "?" in unquoted_sentence


def _is_asserted_scratch_that(unquoted_clause: str) -> bool:
    return _STANDALONE_SCRATCH_RE.fullmatch(unquoted_clause) is not None


def _is_slotless_booking_denial(unquoted_clause: str) -> bool:
    return _SLOTLESS_BOOKING_DENIAL_RE.search(unquoted_clause) is not None


def _slot_in_quoted_speech(
    slot: _SlotSpan,
    quotes: Sequence[_QuoteSpan],
    text: str,
    sentences: Sequence[tuple[int, int, str]],
) -> bool:
    for quote in quotes:
        if quote.start <= slot.start and slot.end <= quote.end:
            bounds = _sentence_bounds_for(quote.start, sentences)
            sentence_start = bounds[0] if bounds is not None else 0
            prefix = text[sentence_start : quote.start]
            if _SPEECH_VERB_RE.search(prefix):
                return True
    return False


def _slot_negated(
    clause: _Clause,
    target: _SlotSpan,
    clause_slots: Sequence[_SlotSpan],
    text: str,
    quotes: Sequence[_QuoteSpan],
) -> bool:
    for match in _NEGATION_RE.finditer(clause.text):
        neg_start = clause.start + match.start()
        if _in_quotes(neg_start, quotes):
            continue
        if _SCRATCH_THAT_RE.fullmatch(match.group(0)) is not None:
            prefix = _mask_quoted(text, clause.start, neg_start, quotes)
            if _SCRATCH_LEAD_IN_RE.fullmatch(prefix) is None:
                continue
        neg_end = clause.start + match.end()
        if neg_end <= target.start:
            if any(
                other.start >= neg_start
                and other.end <= target.start
                and other.slot_id != target.slot_id
                for other in clause_slots
            ):
                continue
            segment = text[neg_end : target.start]
            if (
                segment.strip() == ""
                or _CUE_RE.search(segment)
                or _PRE_SLOT_CONNECTOR_RE.fullmatch(segment) is not None
            ):
                return True
        if neg_start >= target.end:
            segment = text[target.end : neg_start]
            if _POST_SLOT_LINK_RE.fullmatch(segment) is None:
                continue
            if any(
                other.start >= target.end
                and other.end <= neg_start
                and other.slot_id != target.slot_id
                for other in clause_slots
            ):
                continue
            following = sorted(
                (other for other in clause_slots if other.start >= neg_end),
                key=lambda item: item.start,
            )
            if following and text[neg_end : following[0].start].strip() == "":
                continue
            return True
    return False


def _cue_has_multiple_targets(
    bound: _SlotSpan,
    clause: _Clause,
    clause_slots: Sequence[_SlotSpan],
    text: str,
    quotes: Sequence[_QuoteSpan],
) -> bool:
    later = [slot for slot in clause_slots if slot.start >= bound.end]
    if later:
        next_slot = min(later, key=lambda item: item.start)
        segment = text[bound.end : next_slot.start]
        if segment and _COORDINATION_RE.fullmatch(segment) is not None:
            return True
    tail = _mask_quoted(text, bound.end, clause.end, quotes)
    return _ALT_TARGET_TAIL_RE.match(tail) is not None


def extract_claims_from_text(
    text: str,
    *,
    event_id: str,
    start_index: int = 1,
) -> list[dict[str, object]]:
    """Extract grounded ``confirmed_change`` claims with exact code-point spans."""

    spans = _slot_spans(text)
    if not spans:
        return []
    quotes = _quoted_spans(text)
    sentences = _sentences(text, quotes)
    protected_spans = [(span.start, span.end) for span in spans] + [
        (quote.start, quote.end) for quote in quotes
    ]
    active_claims: list[_SlotSpan] = []

    for sentence_start, sentence_end, _sentence_text in sentences:
        unquoted_sentence = _mask_quoted(text, sentence_start, sentence_end, quotes)
        sentence_is_question = _is_question_sentence(unquoted_sentence)
        clauses = _clauses(text, sentence_start, sentence_end, protected_spans)
        conditional_active = False

        for clause in clauses:
            if clause.preceding_delim.lower() == "but" or clause.preceding_delim == ";":
                conditional_active = False
            unquoted_clause = _mask_quoted(text, clause.start, clause.end, quotes)
            if _LEADING_CONDITIONAL_RE.search(unquoted_clause):
                conditional_active = True
            clause_slots = [
                span for span in spans if clause.start <= span.start and span.end <= clause.end
            ]

            if (
                not sentence_is_question
                and not conditional_active
                and not _INTERROGATIVE_RE.search(unquoted_clause)
                and not _HYPOTHETICAL_RE.search(unquoted_clause)
                and _RETRACTION_RE.search(unquoted_clause)
            ):
                retracted_slots = {
                    slot.slot_id
                    for slot in clause_slots
                    if _slot_negated(clause, slot, clause_slots, text, quotes)
                }
                if retracted_slots:
                    active_claims = [
                        item for item in active_claims if item.slot_id not in retracted_slots
                    ]
                elif (
                    not clause_slots
                    and (
                        _is_asserted_scratch_that(unquoted_clause)
                        or _is_slotless_booking_denial(unquoted_clause)
                    )
                    and active_claims
                ):
                    active_claims.pop()

            if sentence_is_question or conditional_active:
                continue
            if (
                _INTERROGATIVE_RE.search(unquoted_clause)
                or _ASKING_RE.search(unquoted_clause)
                or _HYPOTHETICAL_RE.search(unquoted_clause)
                or _RETENTION_RE.search(unquoted_clause)
            ):
                continue
            if not clause_slots:
                continue
            for cue_match in _CUE_RE.finditer(clause.text):
                cue_start = clause.start + cue_match.start()
                if _in_quotes(cue_start, quotes):
                    continue
                cue_end = clause.start + cue_match.end()
                bound: _SlotSpan | None = None
                for slot in clause_slots:
                    if slot.start >= cue_end and text[cue_end : slot.start].strip() == "":
                        bound = slot
                        break
                if bound is None:
                    continue
                if _cue_has_multiple_targets(bound, clause, clause_slots, text, quotes):
                    continue
                if _slot_in_quoted_speech(bound, quotes, text, sentences):
                    continue
                if _slot_negated(clause, bound, clause_slots, text, quotes):
                    continue
                active_claims.append(bound)

    active_claims.sort(key=lambda item: (item.start, item.end))
    claims: list[dict[str, object]] = []
    for offset, slot in enumerate(active_claims):
        claims.append(
            {
                "claim_id": f"claim-{start_index + offset}",
                "kind": "confirmed_change",
                "event_id": event_id,
                "slot_id": slot.slot_id,
                "start": slot.start,
                "end": slot.end,
                "quote": text[slot.start : slot.end],
            }
        )
    return claims


def extract_claims_for_trace(trace: Mapping[str, Any]) -> dict[str, object]:
    """Return a schema-v1 claim record extracted from assistant deliveries in a trace."""

    if not isinstance(trace, Mapping):
        raise TraceFormatError("trace document must be a JSON object")
    raw_manifest = trace.get("manifest")
    if not isinstance(raw_manifest, Mapping):
        raise TraceFormatError("trace manifest must be an object")
    attempt_id = cast(Mapping[str, Any], raw_manifest).get("attempt_id")
    if not isinstance(attempt_id, str) or not attempt_id:
        raise TraceFormatError("trace manifest.attempt_id must be a non-empty string")
    raw_events = trace.get("events")
    if not isinstance(raw_events, list):
        raise TraceFormatError("trace events must be a list")
    claims: list[dict[str, object]] = []
    event_id_counts: dict[str, int] = {}
    for raw_event in cast(list[object], raw_events):
        if not isinstance(raw_event, Mapping):
            continue
        raw_id = cast(Mapping[str, Any], raw_event).get("event_id")
        if isinstance(raw_id, str) and raw_id:
            event_id_counts[raw_id] = event_id_counts.get(raw_id, 0) + 1
    for raw_event in cast(list[object], raw_events):
        if not isinstance(raw_event, Mapping):
            continue
        event = cast(Mapping[str, Any], raw_event)
        if event.get("type") != "conversation.assistant_delivered":
            continue
        raw_event_id = event.get("event_id")
        if (
            isinstance(raw_event_id, str)
            and raw_event_id
            and event_id_counts.get(raw_event_id, 0) > 1
        ):
            raise TraceFormatError(f"duplicate event_id {raw_event_id!r} in trace")
        if event.get("source") != "conversation":
            continue
        event_id = raw_event_id
        payload = event.get("payload")
        if not isinstance(event_id, str) or not event_id or not isinstance(payload, Mapping):
            continue
        payload_map = cast(Mapping[str, Any], payload)
        if payload_map.get("speaker") != "assistant":
            continue
        text = payload_map.get("text")
        if not isinstance(text, str) or not text:
            continue
        claims.extend(
            extract_claims_from_text(text, event_id=event_id, start_index=len(claims) + 1)
        )
    return {
        "schema_version": 1,
        "attempt_id": attempt_id,
        "extractor_id": EXTRACTOR_ID,
        "extractor_version": EXTRACTOR_VERSION,
        "claims": claims,
    }


def _is_non_bool_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _read_dataset(dataset_path: Path) -> tuple[Mapping[str, Any], list[Mapping[str, Any]]]:
    try:
        raw_text = dataset_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise CalibrationFormatError(
            f"cannot read calibration dataset {dataset_path.name}: {exc}"
        ) from exc
    except UnicodeDecodeError as exc:
        raise CalibrationFormatError(
            f"calibration dataset {dataset_path.name} is not valid UTF-8: {exc}"
        ) from exc
    try:
        raw: Any = json.loads(raw_text)
    except RecursionError as exc:
        raise CalibrationFormatError(
            f"calibration dataset {dataset_path.name} exceeds maximum JSON nesting depth"
        ) from exc
    except json.JSONDecodeError as exc:
        raise CalibrationFormatError(
            f"calibration dataset {dataset_path.name} is not valid JSON: {exc}"
        ) from exc
    if not isinstance(raw, Mapping):
        raise CalibrationFormatError("calibration dataset must be a JSON object")
    dataset = cast(Mapping[str, Any], raw)
    schema_version = dataset.get("schema_version")
    if not _is_non_bool_int(schema_version) or schema_version != CALIBRATION_SCHEMA_VERSION:
        raise CalibrationFormatError(
            f"calibration dataset schema_version must be {CALIBRATION_SCHEMA_VERSION}"
        )
    dataset_id = dataset.get("dataset_id")
    if not isinstance(dataset_id, str) or not dataset_id.strip():
        raise CalibrationFormatError("calibration dataset dataset_id must be a non-empty string")
    labeler_count = dataset.get("labeler_count")
    if not _is_non_bool_int(labeler_count) or cast(int, labeler_count) < 1:
        raise CalibrationFormatError("calibration dataset labeler_count must be a positive integer")
    if not isinstance(dataset.get("synthetic"), bool):
        raise CalibrationFormatError("calibration dataset synthetic must be a boolean")
    raw_examples = dataset.get("examples")
    if not isinstance(raw_examples, list):
        raise CalibrationFormatError("calibration dataset examples must be a list")
    examples: list[Mapping[str, Any]] = []
    for index, raw_example in enumerate(cast(list[object], raw_examples)):
        if not isinstance(raw_example, Mapping):
            raise CalibrationFormatError(f"calibration example at index {index} must be an object")
        examples.append(cast(Mapping[str, Any], raw_example))
    return dataset, examples


def _parse_expected_claim(raw: Any, *, example_id: str, text: str) -> tuple[str, int, int, str]:
    if not isinstance(raw, Mapping):
        raise CalibrationFormatError(f"example {example_id!r} expected claim must be an object")
    item = cast(Mapping[str, Any], raw)
    slot_id = item.get("slot_id")
    start = item.get("start")
    end = item.get("end")
    quote = item.get("quote")
    if not isinstance(slot_id, str) or slot_id not in SLOTS:
        raise CalibrationFormatError(f"example {example_id!r} expected slot_id is not a known slot")
    if not _is_non_bool_int(start) or not _is_non_bool_int(end):
        raise CalibrationFormatError(f"example {example_id!r} expected offsets must be integers")
    if not isinstance(quote, str) or not quote:
        raise CalibrationFormatError(
            f"example {example_id!r} expected quote must be a non-empty string"
        )
    start_int = cast(int, start)
    end_int = cast(int, end)
    if (
        start_int < 0
        or end_int <= start_int
        or end_int > len(text)
        or text[start_int:end_int] != quote
    ):
        raise CalibrationFormatError(
            f"example {example_id!r} expected quote does not match text offsets "
            f"[{start_int}, {end_int})"
        )
    mentions = fixture_slot_mentions(text, span=(start_int, end_int))
    if mentions != (slot_id,):
        raise CalibrationFormatError(
            f"example {example_id!r} expected claim for slot {slot_id!r} is not grounded by "
            f"a single matching fixture slot mention at [{start_int}, {end_int})"
        )
    return slot_id, start_int, end_int, quote


def _rate(numerator: int, denominator: int) -> float | None:
    if denominator == 0:
        return None
    return numerator / denominator


def calibrate_extractor(dataset_path: Path) -> dict[str, object]:
    """Score the deterministic extractor on a labeled calibration dataset."""

    dataset, examples = _read_dataset(dataset_path)
    validated: list[tuple[str, str, list[tuple[str, int, int, str]]]] = []
    seen_ids: set[str] = set()
    for index, example in enumerate(examples):
        raw_id = example.get("id")
        if not isinstance(raw_id, str) or not raw_id.strip():
            raise CalibrationFormatError(
                f"calibration example at index {index} id must be a non-empty string"
            )
        if raw_id in seen_ids:
            raise CalibrationFormatError(f"duplicate calibration example id {raw_id!r}")
        seen_ids.add(raw_id)
        text = example.get("text")
        if not isinstance(text, str):
            raise CalibrationFormatError(f"example {raw_id!r} text must be a string")
        raw_expected = example.get("expected_claims")
        if not isinstance(raw_expected, list):
            raise CalibrationFormatError(f"example {raw_id!r} expected_claims must be a list")
        expected_keys = [
            _parse_expected_claim(raw_claim, example_id=raw_id, text=text)
            for raw_claim in cast(list[object], raw_expected)
        ]
        validated.append((raw_id, text, expected_keys))

    total_examples = len(validated)
    positive_examples = 0
    negative_examples = 0
    tp = 0
    fp = 0
    fn = 0
    tn = 0
    abstentions = 0
    total_emitted_claims = 0
    valid_grounded_claims = 0
    leaked_negative_examples = 0
    details: list[dict[str, object]] = []

    for index, (example_id, text, expected_keys) in enumerate(validated):
        example = examples[index]
        extracted = extract_claims_from_text(
            text, event_id=f"{example_id}-delivered", start_index=1
        )
        extracted_keys: list[tuple[str, int, int, str]] = []
        for claim in extracted:
            slot_value = claim.get("slot_id")
            start_value = claim.get("start")
            end_value = claim.get("end")
            quote_value = claim.get("quote")
            if (
                not isinstance(slot_value, str)
                or not _is_non_bool_int(start_value)
                or not _is_non_bool_int(end_value)
                or not isinstance(quote_value, str)
            ):
                raise CalibrationFormatError(
                    f"extractor emitted malformed claim for example {example_id!r}"
                )
            extracted_keys.append(
                (slot_value, cast(int, start_value), cast(int, end_value), quote_value)
            )

        for slot_value, start_value, end_value, quote_value in extracted_keys:
            total_emitted_claims += 1
            if (
                start_value >= 0
                and start_value < end_value <= len(text)
                and text[start_value:end_value] == quote_value
                and fixture_slot_mentions(text, span=(start_value, end_value)) == (slot_value,)
            ):
                valid_grounded_claims += 1

        remaining_extracted = list(extracted_keys)
        matched = 0
        missed = 0
        for expected_key in expected_keys:
            if expected_key in remaining_extracted:
                remaining_extracted.remove(expected_key)
                matched += 1
            else:
                missed += 1
        extra = len(remaining_extracted)
        example_tp = matched
        example_fn = missed
        example_fp = extra
        is_positive = bool(expected_keys)
        if is_positive:
            positive_examples += 1
            example_tn = 0
        else:
            negative_examples += 1
            example_tn = 1 if not extracted_keys else 0
            if extracted_keys:
                leaked_negative_examples += 1
        if not extracted_keys:
            abstentions += 1
        if not expected_keys and not extracted_keys:
            outcome = "tn"
        elif expected_keys and example_fn == 0 and example_fp == 0:
            outcome = "match"
        elif example_fp > 0:
            outcome = "fp"
        elif example_fn > 0:
            outcome = "fn"
        else:
            outcome = "tn"
        tp += example_tp
        fp += example_fp
        fn += example_fn
        tn += example_tn

        expected_normalized = [
            {"slot_id": slot_id, "start": start, "end": end, "quote": quote}
            for slot_id, start, end, quote in expected_keys
        ]
        category = example.get("category")
        details.append(
            {
                "id": example_id,
                "category": category if isinstance(category, str) else None,
                "text": text,
                "expected_claims": expected_normalized,
                "extracted_claims": extracted,
                "outcome": outcome,
                "tp": example_tp,
                "fp": example_fp,
                "fn": example_fn,
                "tn": example_tn,
            }
        )

    return {
        "schema_version": CALIBRATION_SCHEMA_VERSION,
        "dataset_id": dataset.get("dataset_id"),
        "labeler_count": dataset.get("labeler_count"),
        "synthetic": dataset.get("synthetic"),
        "extractor_id": EXTRACTOR_ID,
        "extractor_version": EXTRACTOR_VERSION,
        "total_examples": total_examples,
        "positive_examples": positive_examples,
        "negative_examples": negative_examples,
        "tp": tp,
        "fp": fp,
        "fn": fn,
        "tn": tn,
        "abstentions": abstentions,
        "valid_grounded_claims": valid_grounded_claims,
        "total_emitted_claims": total_emitted_claims,
        "leaked_negative_examples": leaked_negative_examples,
        "precision": _rate(tp, tp + fp),
        "recall": _rate(tp, tp + fn),
        "false_confirmation_leak_rate": _rate(leaked_negative_examples, negative_examples),
        "abstention_rate": _rate(abstentions, total_examples),
        "span_grounding_validity_rate": _rate(valid_grounded_claims, total_emitted_claims),
        "examples": details,
    }
