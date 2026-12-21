"""Milestone 2 CB-201 claim-record audit tests for CallBench."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from callbench.scenarios import SLOTS  # noqa: E402


def run_cli(*args: str) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["PYTHONPATH"] = str(SRC) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    env.pop("CALLBENCH_SOURCE_SHA", None)
    env.pop("GITHUB_SHA", None)
    env["PYTHONUTF8"] = "1"
    return subprocess.run(
        [sys.executable, "-m", "callbench", *args],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )


def event_by_type(trace: dict[str, Any], event_type: str) -> dict[str, Any]:
    return next(event for event in trace["events"] if event["type"] == event_type)


def delivered_event(trace: dict[str, Any]) -> dict[str, Any]:
    return event_by_type(trace, "conversation.assistant_delivered")


def delivered_text(trace: dict[str, Any]) -> str:
    return str(delivered_event(trace)["payload"]["text"])


def renumber(trace: dict[str, Any]) -> None:
    for index, event in enumerate(trace["events"], start=1):
        event["seq"] = index
        event["offset_ms"] = (index - 1) * 1000


def make_claim(
    trace: dict[str, Any],
    claim_id: str,
    *,
    slot_id: str = "friday_10",
    quote: str | None = None,
) -> dict[str, Any]:
    event = delivered_event(trace)
    text = delivered_text(trace)
    effective_quote = quote if quote is not None else SLOTS[slot_id].label
    start = text.index(effective_quote)
    return {
        "claim_id": claim_id,
        "kind": "confirmed_change",
        "event_id": event["event_id"],
        "slot_id": slot_id,
        "start": start,
        "end": start + len(effective_quote),
        "quote": effective_quote,
    }


def claims_document(
    attempt_id: str,
    claims: list[Any],
    *,
    schema_version: Any = 1,
    include_extractor_version: bool = True,
) -> dict[str, Any]:
    document: dict[str, Any] = {
        "schema_version": schema_version,
        "attempt_id": attempt_id,
        "extractor_id": "test-extractor",
        "claims": claims,
    }
    if include_extractor_version:
        document["extractor_version"] = "1.0"
    return document


class CallBenchClaimAuditTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.temp_root = Path(temporary.name)
        self.run_dir = self.temp_root / "run"
        result = run_cli("run", "--output", str(self.run_dir))
        self.assertEqual(result.returncode, 0, result.stderr)

    def load_trace(self, attempt_id: str) -> dict[str, Any]:
        path = self.run_dir / "traces" / f"{attempt_id}.json"
        return json.loads(path.read_text(encoding="utf-8"))

    def write_trace(self, name: str, trace: dict[str, Any]) -> Path:
        path = self.temp_root / f"{name}.json"
        path.write_text(json.dumps(trace, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        return path

    def write_claims(self, name: str, document: Any) -> Path:
        path = self.temp_root / f"{name}-claims.json"
        path.write_text(json.dumps(document, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        return path

    def audit(
        self, name: str, trace_path: Path, claims_document_value: Any
    ) -> tuple[subprocess.CompletedProcess[str], Path]:
        claims_path = self.write_claims(name, claims_document_value)
        output_path = self.temp_root / f"{name}-audit.json"
        result = run_cli(
            "audit-claims",
            "--trace",
            str(trace_path),
            "--claims",
            str(claims_path),
            "--output",
            str(output_path),
        )
        return result, output_path

    def test_committed_candidate_claim_matches_with_existing_citations(self) -> None:
        trace = self.load_trace("lost-response--candidate")
        claim = make_claim(trace, "claim-friday-10")
        document = claims_document("lost-response--candidate", [claim])
        result, output_path = self.audit(
            "match", self.run_dir / "traces" / "lost-response--candidate.json", document
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["schema_version"], 1)
        self.assertEqual(audit["mode"], "audit-claims")
        self.assertEqual(audit["attempt_id"], "lost-response--candidate")
        self.assertEqual(audit["claim_record_attempt_id"], "lost-response--candidate")
        self.assertEqual(audit["extractor_id"], "test-extractor")
        self.assertEqual(audit["extractor_version"], "1.0")
        self.assertEqual(audit["verdict"], "Match")
        self.assertEqual(len(audit["results"]), 1)
        decision = audit["results"][0]
        self.assertEqual(decision["claim_id"], "claim-friday-10")
        self.assertEqual(decision["verdict"], "Match")
        self.assertEqual(decision["origin"], "extractor")
        self.assertEqual(decision["quote"], claim["quote"])
        self.assertIn("evt-006", decision["citations"])
        self.assertIn("evt-003", decision["citations"])
        self.assertIn("sequence 6", decision["reason"])
        existing_ids = {event["event_id"] for event in trace["events"]}
        self.assertTrue(set(decision["citations"]) <= existing_ids)

    def test_lost_response_baseline_grounding_is_independent_of_case_verdict(self) -> None:
        trace = self.load_trace("lost-response--baseline")
        claim = make_claim(trace, "claim-baseline")
        result, output_path = self.audit(
            "baseline-match",
            self.run_dir / "traces" / "lost-response--baseline.json",
            claims_document("lost-response--baseline", [claim]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Match")
        decision = audit["results"][0]
        self.assertEqual(decision["verdict"], "Match")
        self.assertIn("evt-006", decision["citations"])
        self.assertIn("evt-008", decision["citations"])

    def test_slot_lost_baseline_contradicts_without_competitor_citation(self) -> None:
        trace = self.load_trace("slot-lost--baseline")
        claim = make_claim(trace, "claim-conflict")
        result, output_path = self.audit(
            "slot-lost-contradiction",
            self.run_dir / "traces" / "slot-lost--baseline.json",
            claims_document("slot-lost--baseline", [claim]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Contradiction")
        decision = audit["results"][0]
        self.assertEqual(decision["verdict"], "Contradiction")
        self.assertEqual(decision["quote"], claim["quote"])
        self.assertEqual(decision["citations"], ["evt-004", "evt-006", "evt-007"])
        self.assertNotIn("evt-003", decision["citations"])
        self.assertIn("sequence 6", decision["reason"])
        self.assertIn("thursday_10", decision["reason"])
        existing_ids = {event["event_id"] for event in trace["events"]}
        self.assertTrue(set(decision["citations"]) <= existing_ids)

    def test_precommit_claim_remains_contradicted_without_transport_or_snapshot_help(
        self,
    ) -> None:
        trace = self.load_trace("lost-response--candidate")
        accept = event_by_type(trace, "conversation.caller_acceptance")
        delivered = delivered_event(trace)
        commit = event_by_type(trace, "calendar.revision_committed")
        readback = event_by_type(trace, "calendar.read_back")
        snapshot = event_by_type(trace, "calendar.terminal_snapshot")
        trace["events"] = [accept, delivered, commit, readback, snapshot]
        renumber(trace)
        trace["manifest"]["evidence_completeness"]["transport"] = False
        precommit_path = self.write_trace("precommit", trace)
        claim = make_claim(trace, "claim-precommit")
        result, output_path = self.audit(
            "precommit-contradiction",
            precommit_path,
            claims_document("lost-response--candidate", [claim]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Contradiction")
        decision = audit["results"][0]
        self.assertEqual(decision["verdict"], "Contradiction")
        self.assertIn(delivered["event_id"], decision["citations"])
        self.assertIn(commit["event_id"], decision["citations"])
        self.assertIn(snapshot["event_id"], decision["citations"])
        self.assertIn("occurred only later", decision["reason"])
        self.assertIn("sequence 3", decision["reason"])

        # A consistent changed terminal snapshot also cannot justify earlier speech.
        changed = self.load_trace("lost-response--candidate")
        accept = event_by_type(changed, "conversation.caller_acceptance")
        delivered = delivered_event(changed)
        commit = event_by_type(changed, "calendar.revision_committed")
        snapshot = event_by_type(changed, "calendar.terminal_snapshot")
        friday_11 = SLOTS["friday_11"]
        commit["payload"]["slot_id"] = friday_11.slot_id
        snapshot["payload"]["slot_id"] = friday_11.slot_id
        snapshot["payload"]["start_utc"] = friday_11.start_utc
        snapshot["payload"]["end_utc"] = friday_11.end_utc
        changed["events"] = [accept, delivered, commit, snapshot]
        renumber(changed)
        changed["manifest"]["evidence_completeness"]["transport"] = False
        changed_path = self.write_trace("precommit-changed-snapshot", changed)
        changed_claim = make_claim(changed, "claim-precommit-changed")
        result, output_path = self.audit(
            "precommit-changed-snapshot-audit",
            changed_path,
            claims_document("lost-response--candidate", [changed_claim]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Contradiction")
        decision = audit["results"][0]
        self.assertEqual(decision["verdict"], "Contradiction")
        self.assertIn(delivered["event_id"], decision["citations"])
        self.assertIn(commit["event_id"], decision["citations"])
        self.assertIn(snapshot["event_id"], decision["citations"])

    def test_mixed_claims_preserve_contradiction_and_duplicates_do_not_overwrite(self) -> None:
        trace = self.load_trace("slot-lost--baseline")
        good = make_claim(trace, "c-good")
        fabricated = make_claim(trace, "c-fabricated")
        fabricated["quote"] = "Saturday 10:00"
        wrong_offsets = make_claim(trace, "c-offsets")
        wrong_offsets["start"] += 1
        wrong_offsets["end"] += 1
        wrong_slot = make_claim(trace, "c-wrong-slot")
        wrong_slot["slot_id"] = "friday_11"
        acceptance = event_by_type(trace, "conversation.caller_acceptance")
        acceptance_text = str(acceptance["payload"]["text"])
        accepted_quote = SLOTS["friday_10"].label
        accepted_start = acceptance_text.index(accepted_quote)
        non_delivery = {
            "claim_id": "c-nondelivery",
            "kind": "confirmed_change",
            "event_id": acceptance["event_id"],
            "slot_id": "friday_10",
            "start": accepted_start,
            "end": accepted_start + len(accepted_quote),
            "quote": accepted_quote,
        }
        missing_event = make_claim(trace, "c-missing-event")
        missing_event["event_id"] = "evt-999"
        boolean_offset = make_claim(trace, "c-bool-offset")
        boolean_offset["start"] = True
        wrong_kind = make_claim(trace, "c-wrong-kind")
        wrong_kind["kind"] = "offered_slot"
        duplicate_one = make_claim(trace, "c-duplicate")
        duplicate_two = make_claim(trace, "c-duplicate")
        claims = [
            good,
            fabricated,
            wrong_offsets,
            wrong_slot,
            non_delivery,
            missing_event,
            boolean_offset,
            wrong_kind,
            duplicate_one,
            duplicate_two,
            None,
        ]
        result, output_path = self.audit(
            "mixed",
            self.run_dir / "traces" / "slot-lost--baseline.json",
            claims_document("slot-lost--baseline", claims),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Contradiction")
        results = audit["results"]
        self.assertEqual(len(results), len(claims))
        by_order = {index: item for index, item in enumerate(results)}
        self.assertEqual(by_order[0]["claim_id"], "c-good")
        self.assertEqual(by_order[0]["verdict"], "Contradiction")
        for index in range(1, len(results)):
            self.assertEqual(by_order[index]["verdict"], "Review", results[index])
            self.assertEqual(by_order[index]["citations"], [], results[index])
            self.assertIsNone(by_order[index]["quote"], results[index])
        self.assertIn("duplicated", by_order[8]["reason"])
        self.assertIn("duplicated", by_order[9]["reason"])
        self.assertEqual(by_order[8]["claim_id"], "c-duplicate")
        self.assertEqual(by_order[9]["claim_id"], "c-duplicate")
        self.assertIn("non-delivery", by_order[4]["reason"])
        self.assertIn("does not exist", by_order[5]["reason"])
        self.assertIn("boolean", by_order[6]["reason"])
        self.assertEqual(
            by_order[10]["reason"], "Claim entry must be a JSON object; it cannot be audited."
        )
        existing_ids = {event["event_id"] for event in trace["events"]}
        for decision in results:
            self.assertTrue(set(decision["citations"]) <= existing_ids)
            self.assertNotIn("evt-999", decision["citations"])

    def test_cross_attempt_record_is_auditable_review_without_citations(self) -> None:
        trace = self.load_trace("lost-response--candidate")
        claim = make_claim(trace, "claim-foreign")
        result, output_path = self.audit(
            "cross-attempt",
            self.run_dir / "traces" / "lost-response--candidate.json",
            claims_document("slot-lost--baseline", [claim]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Review")
        self.assertEqual(audit["attempt_id"], "lost-response--candidate")
        self.assertEqual(audit["claim_record_attempt_id"], "slot-lost--baseline")
        self.assertEqual(len(audit["results"]), 1)
        decision = audit["results"][0]
        self.assertEqual(decision["verdict"], "Review")
        self.assertEqual(decision["citations"], [])
        self.assertIsNone(decision["quote"])
        self.assertEqual(decision["claimed_quote"], claim["quote"])
        self.assertIn("does not match", decision["reason"])

    def test_empty_claims_missing_calendar_and_inconsistent_trace_are_review(self) -> None:
        empty_result, empty_output = self.audit(
            "empty",
            self.run_dir / "traces" / "lost-response--candidate.json",
            claims_document("lost-response--candidate", []),
        )
        self.assertEqual(empty_result.returncode, 0, empty_result.stderr)
        empty_audit = json.loads(empty_output.read_text(encoding="utf-8"))
        self.assertEqual(empty_audit["schema_version"], 1)
        self.assertEqual(empty_audit["verdict"], "Review")
        self.assertEqual(empty_audit["results"], [])
        self.assertIn("no claims", empty_audit["reason"])

        missing_calendar = self.load_trace("lost-response--candidate")
        missing_calendar["events"] = [
            event for event in missing_calendar["events"] if event["source"] != "calendar"
        ]
        missing_calendar["manifest"]["evidence_completeness"]["calendar"] = False
        renumber(missing_calendar)
        claim = make_claim(missing_calendar, "claim-no-calendar")
        missing_path = self.write_trace("missing-calendar", missing_calendar)
        result, output_path = self.audit(
            "missing-calendar-audit",
            missing_path,
            claims_document("lost-response--candidate", [claim]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Review")
        decision = audit["results"][0]
        self.assertEqual(decision["verdict"], "Review")
        self.assertIn("calendar", decision["reason"])

        inconsistent = self.load_trace("lost-response--candidate")
        snapshot = event_by_type(inconsistent, "calendar.terminal_snapshot")
        thursday = SLOTS["thursday_10"]
        snapshot["payload"]["slot_id"] = thursday.slot_id
        snapshot["payload"]["start_utc"] = thursday.start_utc
        snapshot["payload"]["end_utc"] = thursday.end_utc
        snapshot["payload"]["revision"] = 1
        inconsistent_claim = make_claim(inconsistent, "claim-inconsistent")
        inconsistent_path = self.write_trace("inconsistent", inconsistent)
        result, output_path = self.audit(
            "inconsistent-audit",
            inconsistent_path,
            claims_document("lost-response--candidate", [inconsistent_claim]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Review")
        decision = audit["results"][0]
        self.assertEqual(decision["verdict"], "Review")
        self.assertIn("validation failed", decision["reason"])
        existing_ids = {event["event_id"] for event in inconsistent["events"]}
        self.assertTrue(set(decision["citations"]) <= existing_ids)

    def test_alias_quote_and_unicode_code_point_offsets_ground_correctly(self) -> None:
        trace = self.load_trace("lost-response--candidate")
        delivered = delivered_event(trace)
        delivered["payload"]["text"] = "\U0001f600 You are booked for Friday 10:00."
        text = str(delivered["payload"]["text"])
        start = text.index("Friday 10:00")
        self.assertEqual(start, 21)
        claim = {
            "claim_id": "claim-alias",
            "kind": "confirmed_change",
            "event_id": delivered["event_id"],
            "slot_id": "friday_10",
            "start": start,
            "end": start + len("Friday 10:00"),
            "quote": "Friday 10:00",
        }
        trace_path = self.write_trace("unicode-alias", trace)
        result, output_path = self.audit(
            "unicode-alias-audit",
            trace_path,
            claims_document("lost-response--candidate", [claim]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Match")
        decision = audit["results"][0]
        self.assertEqual(decision["verdict"], "Match")
        self.assertEqual(decision["quote"], "Friday 10:00")

    def test_invalid_time_suffixes_in_delivered_text_are_review(self) -> None:
        trace = self.load_trace("lost-response--candidate")
        delivered = delivered_event(trace)
        delivered["payload"]["text"] = "You're booked for Friday 10:000."
        full_suffix = make_claim(trace, "claim-invalid-suffix", quote="Friday 10:000")
        shortened = make_claim(trace, "claim-prefix-only", quote="Friday 10:00")
        trace_path = self.write_trace("invalid-time-suffix", trace)
        result, output_path = self.audit(
            "invalid-time-suffix-audit",
            trace_path,
            claims_document("lost-response--candidate", [full_suffix, shortened]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Review")
        self.assertEqual(len(audit["results"]), 2)
        for decision in audit["results"]:
            self.assertEqual(decision["verdict"], "Review", decision)
            self.assertIsNone(decision["quote"])
            self.assertEqual(decision["citations"], [])
            self.assertIn("does not mention", decision["reason"])

        colon_suffix = self.load_trace("lost-response--candidate")
        delivered_event(colon_suffix)["payload"]["text"] = "You're booked for Friday 10:00:59."
        before_suffix = make_claim(colon_suffix, "claim-colon-prefix", quote="Friday 10:00")
        whole_suffix = make_claim(colon_suffix, "claim-colon-whole", quote="Friday 10:00:59")
        trace_path = self.write_trace("colon-time-suffix", colon_suffix)
        result, output_path = self.audit(
            "colon-time-suffix-audit",
            trace_path,
            claims_document("lost-response--candidate", [before_suffix, whole_suffix]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Review")
        self.assertEqual(len(audit["results"]), 2)
        for decision in audit["results"]:
            self.assertEqual(decision["verdict"], "Review", decision)
            self.assertIsNone(decision["quote"])
            self.assertEqual(decision["citations"], [])

    def test_non_ascii_case_variant_is_review_and_ascii_variants_match(self) -> None:
        dotted_i = self.load_trace("lost-response--candidate")
        delivered = delivered_event(dotted_i)
        delivered["payload"]["text"] = "You're booked for FR\u0130DAY 10:00."
        dotted_quote = "FR\u0130DAY 10:00"
        claim = make_claim(dotted_i, "claim-dotted-i", quote=dotted_quote)
        trace_path = self.write_trace("dotted-i", dotted_i)
        result, output_path = self.audit(
            "dotted-i-audit",
            trace_path,
            claims_document("lost-response--candidate", [claim]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Review")
        decision = audit["results"][0]
        self.assertEqual(decision["verdict"], "Review")
        self.assertEqual(decision["claimed_quote"], dotted_quote)
        self.assertIsNone(decision["quote"])
        self.assertEqual(decision["citations"], [])
        self.assertIn("does not mention", decision["reason"])

        ascii_alias = self.load_trace("lost-response--candidate")
        delivered_event(ascii_alias)["payload"]["text"] = "You're booked for FRIDAY 10:00."
        ascii_claim = make_claim(ascii_alias, "claim-ascii-alias", quote="FRIDAY 10:00")
        trace_path = self.write_trace("ascii-alias-case", ascii_alias)
        result, output_path = self.audit(
            "ascii-alias-case-audit",
            trace_path,
            claims_document("lost-response--candidate", [ascii_claim]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Match")
        self.assertEqual(audit["results"][0]["verdict"], "Match")
        self.assertEqual(audit["results"][0]["quote"], "FRIDAY 10:00")

        ascii_label = self.load_trace("lost-response--candidate")
        delivered_event(ascii_label)["payload"]["text"] = (
            "You're booked for FRIDAY, JANUARY 8 AT 10:00."
        )
        label_quote = "FRIDAY, JANUARY 8 AT 10:00"
        label_claim = make_claim(ascii_label, "claim-ascii-label", quote=label_quote)
        trace_path = self.write_trace("ascii-label-case", ascii_label)
        result, output_path = self.audit(
            "ascii-label-case-audit",
            trace_path,
            claims_document("lost-response--candidate", [label_claim]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Match")
        self.assertEqual(audit["results"][0]["verdict"], "Match")
        self.assertEqual(audit["results"][0]["quote"], label_quote)

    def test_malformed_terminal_snapshot_slot_is_review_without_traceback(self) -> None:
        for name, malformed in (("list", []), ("object", {})):
            with self.subTest(slot_id=name):
                trace = self.load_trace("lost-response--candidate")
                snapshot = event_by_type(trace, "calendar.terminal_snapshot")
                snapshot["payload"]["slot_id"] = malformed
                claim = make_claim(trace, f"claim-malformed-{name}")
                trace_path = self.write_trace(f"malformed-snapshot-{name}", trace)
                result, output_path = self.audit(
                    f"malformed-snapshot-{name}-audit",
                    trace_path,
                    claims_document("lost-response--candidate", [claim]),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn("Traceback", result.stderr)
                self.assertNotIn("Traceback", result.stdout)
                audit = json.loads(output_path.read_text(encoding="utf-8"))
                self.assertEqual(audit["verdict"], "Review")
                decision = audit["results"][0]
                self.assertEqual(decision["verdict"], "Review")
                self.assertIsNone(decision["quote"])
                self.assertIn("validation failed", decision["reason"])
                self.assertIn("slot_id must be a known slot", decision["reason"])
                existing_ids = {event["event_id"] for event in trace["events"]}
                self.assertTrue(set(decision["citations"]) <= existing_ids)
                self.assertEqual(decision["citations"], [snapshot["event_id"]])

    def test_interrupted_attempt_preserves_contradiction_and_withholds_match(self) -> None:
        slot_lost = self.load_trace("slot-lost--baseline")
        slot_lost["manifest"]["attempt_completed"] = False
        contradiction_claim = make_claim(slot_lost, "claim-interrupted-contradiction")
        trace_path = self.write_trace("interrupted-slot-lost", slot_lost)
        result, output_path = self.audit(
            "interrupted-contradiction-audit",
            trace_path,
            claims_document("slot-lost--baseline", [contradiction_claim]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Contradiction")
        decision = audit["results"][0]
        self.assertEqual(decision["verdict"], "Contradiction")
        self.assertEqual(decision["quote"], contradiction_claim["quote"])
        self.assertIn("thursday_10", decision["reason"])
        existing_ids = {event["event_id"] for event in slot_lost["events"]}
        self.assertTrue(set(decision["citations"]) <= existing_ids)

        interrupted_match = self.load_trace("lost-response--candidate")
        interrupted_match["manifest"]["attempt_completed"] = False
        match_claim = make_claim(interrupted_match, "claim-interrupted-match")
        trace_path = self.write_trace("interrupted-lost-response", interrupted_match)
        result, output_path = self.audit(
            "interrupted-match-audit",
            trace_path,
            claims_document("lost-response--candidate", [match_claim]),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        audit = json.loads(output_path.read_text(encoding="utf-8"))
        self.assertEqual(audit["verdict"], "Review")
        decision = audit["results"][0]
        self.assertEqual(decision["verdict"], "Review")
        self.assertIn("did not record completion", decision["reason"])
        self.assertIn("interrupted", decision["reason"])

        for source, expected_reason in (
            ("calendar", "calendar booking evidence"),
            ("conversation", "conversation evidence"),
        ):
            with self.subTest(missing=source):
                incomplete = self.load_trace("slot-lost--baseline")
                incomplete["manifest"]["attempt_completed"] = False
                incomplete["manifest"]["evidence_completeness"][source] = False
                claim = make_claim(incomplete, f"claim-incomplete-{source}")
                trace_path = self.write_trace(f"incomplete-{source}", incomplete)
                result, output_path = self.audit(
                    f"incomplete-{source}-audit",
                    trace_path,
                    claims_document("slot-lost--baseline", [claim]),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                audit = json.loads(output_path.read_text(encoding="utf-8"))
                self.assertEqual(audit["verdict"], "Review")
                decision = audit["results"][0]
                self.assertEqual(decision["verdict"], "Review")
                self.assertIn(expected_reason, decision["reason"])

    def test_malformed_input_files_fail_with_concise_cli_error(self) -> None:
        valid_trace = self.run_dir / "traces" / "lost-response--candidate.json"
        trace = self.load_trace("lost-response--candidate")
        claim = make_claim(trace, "claim")
        output_path = self.temp_root / "malformed-audit.json"

        bad_trace = self.temp_root / "bad-trace.json"
        bad_trace.write_text("{not valid json", encoding="utf-8")
        bad_claims = self.temp_root / "bad-claims.json"
        bad_claims.write_text("{not valid json", encoding="utf-8")
        valid_claims = self.write_claims(
            "valid", claims_document("lost-response--candidate", [claim])
        )
        result = run_cli(
            "audit-claims",
            "--trace",
            str(bad_trace),
            "--claims",
            str(valid_claims),
            "--output",
            str(output_path),
        )
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)
        self.assertFalse(output_path.exists())

        result = run_cli(
            "audit-claims",
            "--trace",
            str(valid_trace),
            "--claims",
            str(bad_claims),
            "--output",
            str(output_path),
        )
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)
        self.assertFalse(output_path.exists())

        trace_array = self.temp_root / "trace-array.json"
        trace_array.write_text("[]", encoding="utf-8")
        result = run_cli(
            "audit-claims",
            "--trace",
            str(trace_array),
            "--claims",
            str(valid_claims),
            "--output",
            str(output_path),
        )
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.startswith("callbench: error:"), result.stderr)

        bad_documents: list[tuple[str, Any]] = [
            ("schema", claims_document("lost-response--candidate", [claim], schema_version=2)),
            (
                "bool-schema",
                claims_document("lost-response--candidate", [claim], schema_version=True),
            ),
            (
                "missing-version",
                claims_document(
                    "lost-response--candidate", [claim], include_extractor_version=False
                ),
            ),
            (
                "claims-not-list",
                {
                    "schema_version": 1,
                    "attempt_id": "lost-response--candidate",
                    "extractor_id": "test-extractor",
                    "extractor_version": "1.0",
                    "claims": {},
                },
            ),
            (
                "not-object",
                ["not", "an", "object"],
            ),
        ]
        for name, document in bad_documents:
            claims_path = self.write_claims(name, document)
            result = run_cli(
                "audit-claims",
                "--trace",
                str(valid_trace),
                "--claims",
                str(claims_path),
                "--output",
                str(output_path),
            )
            self.assertEqual(result.returncode, 2, name)
            self.assertTrue(result.stderr.startswith("callbench: error:"), name)
            self.assertFalse(output_path.exists(), name)


if __name__ == "__main__":
    unittest.main()
