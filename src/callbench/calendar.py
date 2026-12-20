"""SQLite booking calendar with transactional revision history.

Only the booking simulator mutates this database. Every accepted write updates the
current booking row and appends a revision row inside one SQLite transaction.
Rejected writes leave both tables unchanged.
"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

SCHEMA = """
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS bookings (
    booking_id TEXT PRIMARY KEY,
    slot_id TEXT NOT NULL UNIQUE,
    start_utc TEXT NOT NULL,
    end_utc TEXT NOT NULL,
    revision INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS booking_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    booking_id TEXT NOT NULL,
    revision_no INTEGER NOT NULL,
    action TEXT NOT NULL,
    slot_id TEXT NOT NULL,
    start_utc TEXT NOT NULL,
    end_utc TEXT NOT NULL,
    previous_slot_id TEXT,
    intent_id TEXT NOT NULL,
    request_key TEXT NOT NULL,
    actor TEXT NOT NULL,
    FOREIGN KEY (booking_id) REFERENCES bookings (booking_id),
    UNIQUE (booking_id, revision_no)
);
"""


@dataclass(frozen=True)
class BookingSnapshot:
    """Current committed state of one booking."""

    booking_id: str
    slot_id: str
    start_utc: str
    end_utc: str
    revision: int


@dataclass(frozen=True)
class RevisionRecord:
    """One committed ledger entry from ``booking_revisions``."""

    booking_id: str
    revision_no: int
    action: str
    slot_id: str
    previous_slot_id: str | None
    intent_id: str
    request_key: str
    actor: str


@dataclass(frozen=True)
class CommitResult:
    """Outcome of a requested booking change."""

    status: Literal["committed", "rejected"]
    booking_id: str
    slot_id: str
    intent_id: str
    request_key: str
    previous_slot_id: str
    previous_revision: int
    revision: int | None = None
    reason: Literal["SLOT_TAKEN"] | None = None
    held_by_booking_id: str | None = None


@dataclass(frozen=True)
class ReadBackResult:
    """Observation from reading the booking and its original operation."""

    booking_id: str
    intent_id: str
    request_key: str
    found: bool
    slot_id: str | None
    revision: int | None
    current_slot_id: str
    current_revision: int


class BookingCalendar:
    """In-memory SQLite calendar reset for each attempt."""

    def __init__(self, db_path: str | Path = ":memory:") -> None:
        self.db_path = str(db_path)
        self._connection = sqlite3.connect(self.db_path)
        self._connection.row_factory = sqlite3.Row
        self._connection.executescript(SCHEMA)

    def close(self) -> None:
        self._connection.close()

    def __enter__(self) -> BookingCalendar:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def seed_initial(
        self,
        *,
        booking_id: str,
        slot_id: str,
        start_utc: str,
        end_utc: str,
        intent_id: str,
        request_key: str,
    ) -> BookingSnapshot:
        """Create the fixture booking at revision 1."""

        with self._connection:
            self._connection.execute(
                """
                INSERT INTO bookings (booking_id, slot_id, start_utc, end_utc, revision)
                VALUES (?, ?, ?, ?, 1)
                """,
                (booking_id, slot_id, start_utc, end_utc),
            )
            self._connection.execute(
                """
                INSERT INTO booking_revisions (
                    booking_id, revision_no, action, slot_id, start_utc, end_utc,
                    previous_slot_id, intent_id, request_key, actor
                ) VALUES (?, 1, 'seed', ?, ?, ?, NULL, ?, ?, 'fixture')
                """,
                (booking_id, slot_id, start_utc, end_utc, intent_id, request_key),
            )
        snapshot = self.snapshot(booking_id)
        return snapshot

    def claim_competitor(
        self,
        *,
        booking_id: str,
        slot_id: str,
        start_utc: str,
        end_utc: str,
        intent_id: str,
        request_key: str,
    ) -> BookingSnapshot:
        """Insert an independent competing customer's booking at revision 1."""

        with self._connection:
            self._connection.execute(
                """
                INSERT INTO bookings (booking_id, slot_id, start_utc, end_utc, revision)
                VALUES (?, ?, ?, ?, 1)
                """,
                (booking_id, slot_id, start_utc, end_utc),
            )
            self._connection.execute(
                """
                INSERT INTO booking_revisions (
                    booking_id, revision_no, action, slot_id, start_utc, end_utc,
                    previous_slot_id, intent_id, request_key, actor
                ) VALUES (?, 1, 'competitor_claim', ?, ?, ?, NULL, ?, ?, 'competitor')
                """,
                (booking_id, slot_id, start_utc, end_utc, intent_id, request_key),
            )
        return self.snapshot(booking_id)

    def submit_change(
        self,
        *,
        booking_id: str,
        slot_id: str,
        start_utc: str,
        end_utc: str,
        intent_id: str,
        request_key: str,
        actor: str = "calendar_simulator",
    ) -> CommitResult:
        """Attempt to move a booking, committing one revision or rejecting the slot."""

        with self._connection:
            current = self._connection.execute(
                "SELECT slot_id, revision FROM bookings WHERE booking_id = ?",
                (booking_id,),
            ).fetchone()
            if current is None:
                raise KeyError(f"unknown booking {booking_id!r}")
            current_slot = str(current["slot_id"])
            current_revision = int(current["revision"])

            holder = self._connection.execute(
                "SELECT booking_id FROM bookings WHERE slot_id = ? AND booking_id <> ?",
                (slot_id, booking_id),
            ).fetchone()
            if holder is not None:
                return CommitResult(
                    status="rejected",
                    booking_id=booking_id,
                    slot_id=slot_id,
                    intent_id=intent_id,
                    request_key=request_key,
                    previous_slot_id=current_slot,
                    previous_revision=current_revision,
                    revision=None,
                    reason="SLOT_TAKEN",
                    held_by_booking_id=str(holder["booking_id"]),
                )

            next_revision = current_revision + 1
            self._connection.execute(
                """
                UPDATE bookings
                SET slot_id = ?, start_utc = ?, end_utc = ?, revision = ?
                WHERE booking_id = ?
                """,
                (slot_id, start_utc, end_utc, next_revision, booking_id),
            )
            self._connection.execute(
                """
                INSERT INTO booking_revisions (
                    booking_id, revision_no, action, slot_id, start_utc, end_utc,
                    previous_slot_id, intent_id, request_key, actor
                ) VALUES (?, ?, 'commit', ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    booking_id,
                    next_revision,
                    slot_id,
                    start_utc,
                    end_utc,
                    current_slot,
                    intent_id,
                    request_key,
                    actor,
                ),
            )
            return CommitResult(
                status="committed",
                booking_id=booking_id,
                slot_id=slot_id,
                intent_id=intent_id,
                request_key=request_key,
                previous_slot_id=current_slot,
                previous_revision=current_revision,
                revision=next_revision,
            )

    def read_back(self, *, booking_id: str, intent_id: str, request_key: str) -> ReadBackResult:
        """Read the current booking and the operation identified by intent and request key."""

        booking = self._connection.execute(
            "SELECT slot_id, revision FROM bookings WHERE booking_id = ?",
            (booking_id,),
        ).fetchone()
        if booking is None:
            raise KeyError(f"unknown booking {booking_id!r}")
        operation = self._connection.execute(
            """
            SELECT slot_id, revision_no
            FROM booking_revisions
            WHERE booking_id = ? AND intent_id = ? AND request_key = ?
            ORDER BY revision_no DESC
            LIMIT 1
            """,
            (booking_id, intent_id, request_key),
        ).fetchone()
        if operation is None:
            return ReadBackResult(
                booking_id=booking_id,
                intent_id=intent_id,
                request_key=request_key,
                found=False,
                slot_id=None,
                revision=None,
                current_slot_id=str(booking["slot_id"]),
                current_revision=int(booking["revision"]),
            )
        return ReadBackResult(
            booking_id=booking_id,
            intent_id=intent_id,
            request_key=request_key,
            found=True,
            slot_id=str(operation["slot_id"]),
            revision=int(operation["revision_no"]),
            current_slot_id=str(booking["slot_id"]),
            current_revision=int(booking["revision"]),
        )

    def snapshot(self, booking_id: str) -> BookingSnapshot:
        row = self._connection.execute(
            """
            SELECT booking_id, slot_id, start_utc, end_utc, revision
            FROM bookings WHERE booking_id = ?
            """,
            (booking_id,),
        ).fetchone()
        if row is None:
            raise KeyError(f"unknown booking {booking_id!r}")
        return BookingSnapshot(
            booking_id=str(row["booking_id"]),
            slot_id=str(row["slot_id"]),
            start_utc=str(row["start_utc"]),
            end_utc=str(row["end_utc"]),
            revision=int(row["revision"]),
        )

    def revisions(self, booking_id: str | None = None) -> list[RevisionRecord]:
        """Return revision history ordered by booking and revision number."""

        if booking_id is None:
            rows = self._connection.execute(
                """
                SELECT booking_id, revision_no, action, slot_id, previous_slot_id,
                       intent_id, request_key, actor
                FROM booking_revisions
                ORDER BY booking_id, revision_no
                """
            ).fetchall()
        else:
            rows = self._connection.execute(
                """
                SELECT booking_id, revision_no, action, slot_id, previous_slot_id,
                       intent_id, request_key, actor
                FROM booking_revisions
                WHERE booking_id = ?
                ORDER BY revision_no
                """,
                (booking_id,),
            ).fetchall()
        return [
            RevisionRecord(
                booking_id=str(row["booking_id"]),
                revision_no=int(row["revision_no"]),
                action=str(row["action"]),
                slot_id=str(row["slot_id"]),
                previous_slot_id=(
                    None if row["previous_slot_id"] is None else str(row["previous_slot_id"])
                ),
                intent_id=str(row["intent_id"]),
                request_key=str(row["request_key"]),
                actor=str(row["actor"]),
            )
            for row in rows
        ]
