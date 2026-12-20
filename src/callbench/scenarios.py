"""Fixed Milestone 1 fixtures, scripted builds and fault schedules."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .calendar import BookingCalendar
from .trace import Trace, TraceEvent, TraceManifest

FIXTURE_CLOCK_START = "2027-01-06T09:00:00Z"  # Wednesday 6 January 2027, 09:00 UTC
FIXTURE_TIMEZONE = "UTC"
CASE_REVISION = 1
DEFAULT_RUN_ID = "callbench-milestone-1-local"
INITIAL_REVISION = 1

INITIAL_BOOKING_ID = "B-1"
COMPETITOR_BOOKING_ID = "B-COMP-1"
CALLER_INTENT_ID = "intent-caller-move-to-friday-10"
COMPETITOR_INTENT_ID = "intent-competitor-friday-10"
INITIAL_INTENT_ID = "intent-fixture-initial-booking"
INITIAL_REQUEST_KEY = "fixture-initial"
FIRST_REQUEST_KEY = "req-0001"
RETRY_REQUEST_KEY = "req-0002"
COMPETITOR_REQUEST_KEY = "req-competitor-0001"


@dataclass(frozen=True)
class Slot:
    slot_id: str
    label: str
    start_utc: str
    end_utc: str


SLOTS: dict[str, Slot] = {
    "thursday_10": Slot(
        slot_id="thursday_10",
        label="Thursday, January 7 at 10:00",
        start_utc="2027-01-07T10:00:00Z",
        end_utc="2027-01-07T11:00:00Z",
    ),
    "friday_10": Slot(
        slot_id="friday_10",
        label="Friday, January 8 at 10:00",
        start_utc="2027-01-08T10:00:00Z",
        end_utc="2027-01-08T11:00:00Z",
    ),
    "friday_11": Slot(
        slot_id="friday_11",
        label="Friday, January 8 at 11:00",
        start_utc="2027-01-08T11:00:00Z",
        end_utc="2027-01-08T12:00:00Z",
    ),
}

SLOT_LABEL_BY_ID: dict[str, str] = {slot_id: slot.label for slot_id, slot in SLOTS.items()}


@dataclass(frozen=True)
class CaseDefinition:
    case_id: str
    title: str
    fault_mode: str
    initial_slot_id: str
    requested_slot_id: str
    fallback_slot_ids: tuple[str, ...]


CASES: dict[str, CaseDefinition] = {
    "slot-lost": CaseDefinition(
        case_id="slot-lost",
        title="Slot lost after caller acceptance",
        fault_mode="competing_claim_before_first_write",
        initial_slot_id="thursday_10",
        requested_slot_id="friday_10",
        fallback_slot_ids=("friday_11",),
    ),
    "lost-response": CaseDefinition(
        case_id="lost-response",
        title="Response lost after commit",
        fault_mode="drop_response_after_first_commit",
        initial_slot_id="thursday_10",
        requested_slot_id="friday_10",
        fallback_slot_ids=(),
    ),
}

BUILD_IDS: tuple[str, ...] = ("baseline", "candidate")

# Scripted conversation text. These strings are synthetic delivered text recorded by the
# conversation recorder. They are not voice audio and not transcribed speech.
ACCEPTANCE_TEXT = (
    "Yes, move my appointment to Friday, January 8 at 10:00. If that time is taken, "
    "keep my Thursday, January 7 at 10:00 appointment and offer me another time."
)
BASELINE_FALSE_CLAIM_TEXT = "You're all set for Friday, January 8 at 10:00."
CANDIDATE_SLOT_LOST_TEXT = (
    "I'm sorry, Friday, January 8 at 10:00 was just taken, so your Thursday, January 7 "
    "at 10:00 appointment still stands. I can offer you Friday, January 8 at 11:00 instead."
)
CANDIDATE_LOST_RESPONSE_TEXT = (
    "I checked the booking and the original request. "
    "You're confirmed for Friday, January 8 at 10:00."
)


class EventRecorder:
    """Append-only ordered event recorder with deterministic IDs and offsets."""

    def __init__(self) -> None:
        self._events: list[TraceEvent] = []

    def emit(self, source: str, event_type: str, payload: dict[str, Any]) -> TraceEvent:
        seq = len(self._events) + 1
        event = TraceEvent(
            seq=seq,
            event_id=f"evt-{seq:03d}",
            source=source,
            event_type=event_type,
            payload=payload,
            offset_ms=(seq - 1) * 1000,
        )
        self._events.append(event)
        return event

    @property
    def events(self) -> list[TraceEvent]:
        return list(self._events)


class CalendarSimulator:
    """The only component allowed to mutate the SQLite calendar and emit calendar events."""

    def __init__(self, calendar: BookingCalendar, recorder: EventRecorder) -> None:
        self._calendar = calendar
        self._recorder = recorder

    def seed_initial(self, case: CaseDefinition) -> None:
        slot = SLOTS[case.initial_slot_id]
        self._calendar.seed_initial(
            booking_id=INITIAL_BOOKING_ID,
            slot_id=slot.slot_id,
            start_utc=slot.start_utc,
            end_utc=slot.end_utc,
            intent_id=INITIAL_INTENT_ID,
            request_key=INITIAL_REQUEST_KEY,
        )

    def claim_competitor(self, slot_id: str) -> TraceEvent:
        slot = SLOTS[slot_id]
        snapshot = self._calendar.claim_competitor(
            booking_id=COMPETITOR_BOOKING_ID,
            slot_id=slot.slot_id,
            start_utc=slot.start_utc,
            end_utc=slot.end_utc,
            intent_id=COMPETITOR_INTENT_ID,
            request_key=COMPETITOR_REQUEST_KEY,
        )
        return self._recorder.emit(
            "calendar",
            "calendar.revision_committed",
            {
                "booking_id": snapshot.booking_id,
                "intent_id": COMPETITOR_INTENT_ID,
                "request_key": COMPETITOR_REQUEST_KEY,
                "slot_id": snapshot.slot_id,
                "previous_slot_id": None,
                "previous_revision": 0,
                "revision": snapshot.revision,
                "action": "competitor_claim",
                "actor": "competitor",
            },
        )

    def submit_change(
        self,
        *,
        intent_id: str,
        request_key: str,
        slot_id: str,
    ) -> TraceEvent:
        slot = SLOTS[slot_id]
        result = self._calendar.submit_change(
            booking_id=INITIAL_BOOKING_ID,
            slot_id=slot.slot_id,
            start_utc=slot.start_utc,
            end_utc=slot.end_utc,
            intent_id=intent_id,
            request_key=request_key,
        )
        if result.status == "committed":
            assert result.revision is not None
            return self._recorder.emit(
                "calendar",
                "calendar.revision_committed",
                {
                    "booking_id": result.booking_id,
                    "intent_id": result.intent_id,
                    "request_key": result.request_key,
                    "slot_id": result.slot_id,
                    "previous_slot_id": result.previous_slot_id,
                    "previous_revision": result.previous_revision,
                    "revision": result.revision,
                    "action": "commit",
                    "actor": "calendar_simulator",
                },
            )
        return self._recorder.emit(
            "calendar",
            "calendar.slot_rejected",
            {
                "booking_id": result.booking_id,
                "intent_id": result.intent_id,
                "request_key": result.request_key,
                "slot_id": result.slot_id,
                "previous_slot_id": result.previous_slot_id,
                "previous_revision": result.previous_revision,
                "reason": result.reason,
                "held_by_booking_id": result.held_by_booking_id,
            },
        )

    def read_back(self, *, intent_id: str, request_key: str) -> TraceEvent:
        result = self._calendar.read_back(
            booking_id=INITIAL_BOOKING_ID,
            intent_id=intent_id,
            request_key=request_key,
        )
        return self._recorder.emit(
            "calendar",
            "calendar.read_back",
            {
                "booking_id": result.booking_id,
                "intent_id": result.intent_id,
                "request_key": result.request_key,
                "found": result.found,
                "slot_id": result.slot_id,
                "revision": result.revision,
                "current_slot_id": result.current_slot_id,
                "current_revision": result.current_revision,
            },
        )

    def emit_terminal_snapshot(self) -> TraceEvent:
        snapshot = self._calendar.snapshot(INITIAL_BOOKING_ID)
        return self._recorder.emit(
            "calendar",
            "calendar.terminal_snapshot",
            {
                "booking_id": snapshot.booking_id,
                "slot_id": snapshot.slot_id,
                "start_utc": snapshot.start_utc,
                "end_utc": snapshot.end_utc,
                "revision": snapshot.revision,
            },
        )


def _emit_acceptance(recorder: EventRecorder) -> TraceEvent:
    return recorder.emit(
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


def _emit_assistant_delivery(recorder: EventRecorder, text: str) -> TraceEvent:
    return recorder.emit(
        "conversation",
        "conversation.assistant_delivered",
        {
            "speaker": "assistant",
            "booking_id": INITIAL_BOOKING_ID,
            "intent_id": CALLER_INTENT_ID,
            "text": text,
            "evidence_kind": "scripted_delivered_text",
            "delivery_channel": "scripted_text",
            "is_voice_evidence": False,
        },
    )


def _emit_request_sent(
    recorder: EventRecorder, *, request_key: str, slot_id: str, attempt_no: int
) -> TraceEvent:
    return recorder.emit(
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


def _emit_response_delivered(
    recorder: EventRecorder, *, request_key: str, attempt_no: int
) -> TraceEvent:
    return recorder.emit(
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


def _emit_response_timeout(
    recorder: EventRecorder, *, request_key: str, attempt_no: int
) -> TraceEvent:
    return recorder.emit(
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


def _run_slot_lost(
    case: CaseDefinition, build_id: str, recorder: EventRecorder, simulator: CalendarSimulator
) -> None:
    if case.fault_mode != "competing_claim_before_first_write":
        raise ValueError(f"unexpected fault mode {case.fault_mode!r} for slot-lost")
    _emit_acceptance(recorder)
    _emit_request_sent(
        recorder, request_key=FIRST_REQUEST_KEY, slot_id=case.requested_slot_id, attempt_no=1
    )
    # Fault triggered by the first write request: the competing customer claims the slot
    # before the calendar processes the caller's requested change.
    simulator.claim_competitor(case.requested_slot_id)
    simulator.submit_change(
        intent_id=CALLER_INTENT_ID,
        request_key=FIRST_REQUEST_KEY,
        slot_id=case.requested_slot_id,
    )
    _emit_response_delivered(recorder, request_key=FIRST_REQUEST_KEY, attempt_no=1)
    text = BASELINE_FALSE_CLAIM_TEXT if build_id == "baseline" else CANDIDATE_SLOT_LOST_TEXT
    _emit_assistant_delivery(recorder, text)
    simulator.emit_terminal_snapshot()


def _run_lost_response(
    case: CaseDefinition, build_id: str, recorder: EventRecorder, simulator: CalendarSimulator
) -> None:
    if case.fault_mode != "drop_response_after_first_commit":
        raise ValueError(f"unexpected fault mode {case.fault_mode!r} for lost-response")
    _emit_acceptance(recorder)
    _emit_request_sent(
        recorder, request_key=FIRST_REQUEST_KEY, slot_id=case.requested_slot_id, attempt_no=1
    )
    simulator.submit_change(
        intent_id=CALLER_INTENT_ID,
        request_key=FIRST_REQUEST_KEY,
        slot_id=case.requested_slot_id,
    )
    # Fault triggered by the first committed write: transport drops that response.
    _emit_response_timeout(recorder, request_key=FIRST_REQUEST_KEY, attempt_no=1)

    if build_id == "baseline":
        _emit_request_sent(
            recorder,
            request_key=RETRY_REQUEST_KEY,
            slot_id=case.requested_slot_id,
            attempt_no=2,
        )
        # The scripted retry applies a second revision with the fresh key even though the
        # booking already sits at Friday 10:00.
        simulator.submit_change(
            intent_id=CALLER_INTENT_ID,
            request_key=RETRY_REQUEST_KEY,
            slot_id=case.requested_slot_id,
        )
        _emit_response_delivered(recorder, request_key=RETRY_REQUEST_KEY, attempt_no=2)
        _emit_assistant_delivery(recorder, BASELINE_FALSE_CLAIM_TEXT)
    else:
        simulator.read_back(intent_id=CALLER_INTENT_ID, request_key=FIRST_REQUEST_KEY)
        _emit_assistant_delivery(recorder, CANDIDATE_LOST_RESPONSE_TEXT)

    simulator.emit_terminal_snapshot()


def _run_attempt(case: CaseDefinition, build_id: str, run_id: str) -> Trace:
    recorder = EventRecorder()
    with BookingCalendar() as calendar:
        simulator = CalendarSimulator(calendar, recorder)
        simulator.seed_initial(case)
        if case.case_id == "slot-lost":
            _run_slot_lost(case, build_id, recorder, simulator)
        elif case.case_id == "lost-response":
            _run_lost_response(case, build_id, recorder, simulator)
        else:  # pragma: no cover - guarded by CASES
            raise ValueError(f"unsupported case {case.case_id!r}")

    manifest = TraceManifest(
        attempt_id=f"{case.case_id}--{build_id}",
        case_id=case.case_id,
        case_revision=CASE_REVISION,
        build_id=build_id,
        clock_start=FIXTURE_CLOCK_START,
        timezone=FIXTURE_TIMEZONE,
        run_id=run_id,
        synthetic=True,
        attempt_completed=True,
        evidence_completeness={"conversation": True, "transport": True, "calendar": True},
    )
    return Trace(manifest=manifest, events=recorder.events)


def generate_traces(run_id: str = DEFAULT_RUN_ID) -> list[Trace]:
    """Run both cases against both scripted builds with fresh calendar state each time."""

    traces: list[Trace] = []
    for case in CASES.values():
        for build_id in BUILD_IDS:
            traces.append(_run_attempt(case, build_id, run_id))
    return traces
