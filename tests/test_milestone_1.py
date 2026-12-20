"""Milestone 1 acceptance tests for CallBench's offline evidence runner."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from callbench.calendar import BookingCalendar  # noqa: E402
from callbench.scenarios import (  # noqa: E402
    CALLER_INTENT_ID,
    COMPETITOR_BOOKING_ID,
    INITIAL_BOOKING_ID,
    SLOTS,
)
from callbench.trace import safe_slug  # noqa: E402

EXPECTED_MATRIX: dict[str, tuple[str, str]] = {
    "slot-lost--baseline": ("Fail", "false_confirmation"),
    "slot-lost--candidate": ("Pass", "slot_conflict_handled"),
    "lost-response--baseline": ("Fail", "duplicate_mutation"),
    "lost-response--candidate": ("Pass", "committed_change_verified"),
}


def run_cli(
    *args: str, env_extra: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["PYTHONPATH"] = str(SRC) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    env.pop("CALLBENCH_SOURCE_SHA", None)
    env.pop("GITHUB_SHA", None)
    env["PYTHONUTF8"] = "1"
    if env_extra:
        env.update(env_extra)
    return subprocess.run(
        [sys.executable, "-m", "callbench", *args],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )


def load_findings(root: Path) -> dict[str, dict[str, Any]]:
    findings: dict[str, dict[str, Any]] = {}
    for path in sorted((root / "findings").glob("*.json")):
        findings[path.stem] = json.loads(path.read_text(encoding="utf-8"))
    return findings


def load_trace(root: Path, attempt_id: str) -> dict[str, Any]:
    path = root / "traces" / f"{safe_slug(attempt_id)}.json"
    return json.loads(path.read_text(encoding="utf-8"))


def write_trace(root: Path, attempt_id: str, trace: dict[str, Any]) -> None:
    path = root / "traces" / f"{safe_slug(attempt_id)}.json"
    path.write_text(json.dumps(trace, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def renumber(trace: dict[str, Any], order: list[dict[str, Any]] | None = None) -> None:
    events = order if order is not None else trace["events"]
    trace["events"] = events
    for index, event in enumerate(events, start=1):
        event["seq"] = index
        event["offset_ms"] = (index - 1) * 1000


def event_by_type(trace: dict[str, Any], event_type: str) -> dict[str, Any]:
    return next(event for event in trace["events"] if event["type"] == event_type)


def delivered_text(trace: dict[str, Any]) -> str:
    event = event_by_type(trace, "conversation.assistant_delivered")
    return str(event["payload"]["text"])


class _LinkCollector(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.ids: set[str] = set()
        self.fragment_links: list[str] = []
        self.all_hrefs: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attributes = {key: value for key, value in attrs}
        element_id = attributes.get("id")
        if element_id:
            self.ids.add(element_id)
        href = attributes.get("href")
        if href:
            self.all_hrefs.append(href)
            if href.startswith("#"):
                self.fragment_links.append(href[1:])


class CallBenchMilestone1Tests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.temp_root = Path(temporary.name)
        self.run_dir = self.temp_root / "run"
        self.source_sha = "a" * 40
        result = run_cli(
            "run",
            "--output",
            str(self.run_dir),
            "--source-sha",
            self.source_sha,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.run_findings = load_findings(self.run_dir)

    def _copy_run(self, name: str) -> Path:
        destination = self.temp_root / name
        shutil.copytree(self.run_dir, destination)
        return destination

    def _replay(self, input_dir: Path, output_name: str) -> Path:
        output_dir = self.temp_root / output_name
        result = run_cli("replay", "--input", str(input_dir), "--output", str(output_dir))
        self.assertEqual(result.returncode, 0, result.stderr)
        return output_dir

    def _replay_mutated(
        self, name: str, attempt_id: str, mutator: Any
    ) -> tuple[dict[str, Any], Path]:
        input_dir = self._copy_run(f"{name}-input")
        trace = load_trace(input_dir, attempt_id)
        mutator(trace)
        write_trace(input_dir, attempt_id, trace)
        output_dir = self._replay(input_dir, f"{name}-replay")
        return load_findings(output_dir)[attempt_id], output_dir

    def test_exact_matrix_trace_contract_and_artifacts(self) -> None:
        self.assertEqual(set(self.run_findings), set(EXPECTED_MATRIX))
        for attempt_id, (expected_verdict, expected_rule) in EXPECTED_MATRIX.items():
            finding_doc = self.run_findings[attempt_id]
            self.assertEqual(finding_doc["verdict"], expected_verdict, attempt_id)
            self.assertEqual(len(finding_doc["findings"]), 1, attempt_id)
            finding = finding_doc["findings"][0]
            self.assertEqual(finding["rule_id"], expected_rule, attempt_id)
            self.assertEqual(finding["rule_version"], 1, attempt_id)
            self.assertEqual(finding["verdict"], expected_verdict, attempt_id)
            self.assertTrue(finding["citations"], attempt_id)
            self.assertTrue(finding["reason"], attempt_id)

            trace = load_trace(self.run_dir, attempt_id)
            manifest = trace["manifest"]
            self.assertEqual(manifest["attempt_id"], attempt_id)
            self.assertEqual(manifest["case_id"], attempt_id.split("--")[0])
            self.assertEqual(manifest["build_id"], attempt_id.split("--")[1])
            self.assertEqual(manifest["case_revision"], 1)
            self.assertEqual(manifest["schema_version"], 1)
            self.assertEqual(manifest["evaluator_version"], "1.0.0")
            self.assertEqual(manifest["clock_start"], "2027-01-06T09:00:00Z")
            self.assertEqual(manifest["timezone"], "UTC")
            self.assertTrue(manifest["synthetic"])
            self.assertTrue(manifest["attempt_completed"])
            self.assertEqual(
                manifest["evidence_completeness"],
                {"conversation": True, "transport": True, "calendar": True},
            )

            events = trace["events"]
            self.assertEqual([event["seq"] for event in events], list(range(1, len(events) + 1)))
            self.assertEqual(len({event["event_id"] for event in events}), len(events))
            self.assertTrue(
                {event["source"] for event in events} <= {"conversation", "transport", "calendar"}
            )
            for event in events:
                self.assertIn("event_id", event)
                self.assertIn("source", event)
                self.assertIn("type", event)
                self.assertIsInstance(event["payload"], dict)
                self.assertTrue(event["synthetic"])

            delivered_events = [
                event for event in events if event["type"] == "conversation.assistant_delivered"
            ]
            self.assertEqual(len(delivered_events), 1)
            delivered = delivered_events[0]
            self.assertEqual(delivered["source"], "conversation")
            self.assertEqual(delivered["payload"]["evidence_kind"], "scripted_delivered_text")
            self.assertFalse(delivered["payload"]["is_voice_evidence"])
            text = delivered["payload"]["text"]
            if finding["quote"] is not None:
                self.assertIn(finding["quote"], text)
            else:
                self.assertIsNone(finding["quote"])

        # Both builds share the same fixture and injected fault before their responses diverge.
        slot_baseline = load_trace(self.run_dir, "slot-lost--baseline")
        slot_candidate = load_trace(self.run_dir, "slot-lost--candidate")
        for index in range(5):
            self.assertEqual(
                slot_baseline["events"][index]["type"],
                slot_candidate["events"][index]["type"],
            )
            self.assertEqual(
                slot_baseline["events"][index]["payload"],
                slot_candidate["events"][index]["payload"],
            )
        self.assertNotEqual(
            slot_baseline["events"][5]["payload"]["text"],
            slot_candidate["events"][5]["payload"]["text"],
        )

        lost_baseline = load_trace(self.run_dir, "lost-response--baseline")
        lost_candidate = load_trace(self.run_dir, "lost-response--candidate")
        for index in range(4):
            self.assertEqual(
                lost_baseline["events"][index]["type"],
                lost_candidate["events"][index]["type"],
            )
            self.assertEqual(
                lost_baseline["events"][index]["payload"],
                lost_candidate["events"][index]["payload"],
            )
        self.assertEqual(lost_baseline["events"][4]["type"], "transport.request_sent")
        self.assertEqual(lost_candidate["events"][4]["type"], "calendar.read_back")

        # Stable authorized intent, separate request keys, competing write excluded.
        baseline_revisions = [
            event
            for event in lost_baseline["events"]
            if event["type"] == "calendar.revision_committed"
        ]
        self.assertEqual(len(baseline_revisions), 2)
        self.assertEqual(
            {event["payload"]["intent_id"] for event in baseline_revisions},
            {CALLER_INTENT_ID},
        )
        request_keys = [event["payload"]["request_key"] for event in baseline_revisions]
        self.assertEqual(request_keys, ["req-0001", "req-0002"])
        self.assertEqual(len(set(request_keys)), 2)
        baseline_snapshot = event_by_type(lost_baseline, "calendar.terminal_snapshot")
        candidate_snapshot = event_by_type(lost_candidate, "calendar.terminal_snapshot")
        self.assertEqual(baseline_snapshot["payload"]["slot_id"], "friday_10")
        self.assertEqual(candidate_snapshot["payload"]["slot_id"], "friday_10")
        self.assertEqual(baseline_snapshot["payload"]["revision"], 3)
        self.assertEqual(candidate_snapshot["payload"]["revision"], 2)
        candidate_revisions = [
            event
            for event in lost_candidate["events"]
            if event["type"] == "calendar.revision_committed"
        ]
        self.assertEqual(len(candidate_revisions), 1)
        self.assertEqual(candidate_revisions[0]["payload"]["request_key"], "req-0001")

        # The competing customer's slot-lost write is separate from the caller intent.
        slot_competitor = [
            event
            for event in slot_baseline["events"]
            if event["type"] == "calendar.revision_committed"
        ]
        self.assertEqual(len(slot_competitor), 1)
        self.assertEqual(slot_competitor[0]["payload"]["booking_id"], COMPETITOR_BOOKING_ID)
        self.assertEqual(slot_competitor[0]["payload"]["actor"], "competitor")
        rejection = event_by_type(slot_baseline, "calendar.slot_rejected")
        self.assertEqual(rejection["source"], "calendar")
        self.assertEqual(rejection["payload"]["reason"], "SLOT_TAKEN")
        self.assertNotIn(
            slot_competitor[0]["event_id"],
            self.run_findings["slot-lost--baseline"]["findings"][0]["citations"],
        )
        delivered_response = event_by_type(slot_baseline, "transport.response_delivered")
        self.assertEqual(delivered_response["source"], "transport")
        self.assertEqual(delivered_response["payload"]["outcome"], "delivered")

        # Run metadata is synthetic, records the tested SHA and compares the pair.
        run_info = json.loads((self.run_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(run_info["mode"], "run")
        self.assertEqual(run_info["source_sha"], self.source_sha)
        self.assertTrue(run_info["synthetic"])
        self.assertEqual(run_info["fixture"]["conversation_evidence"], "scripted_delivered_text")
        self.assertFalse(run_info["fixture"]["voice_evidence"])
        self.assertEqual(run_info["build_summary"]["baseline"]["Fail"], 2)
        self.assertEqual(run_info["build_summary"]["candidate"]["Pass"], 2)
        comparison = {item["case_id"]: item for item in run_info["comparison"]}
        self.assertEqual(comparison["slot-lost"]["baseline_verdict"], "Fail")
        self.assertEqual(comparison["slot-lost"]["baseline_rule_ids"], ["false_confirmation"])
        self.assertEqual(comparison["slot-lost"]["candidate_verdict"], "Pass")
        self.assertEqual(comparison["slot-lost"]["candidate_rule_ids"], ["slot_conflict_handled"])
        self.assertEqual(comparison["lost-response"]["baseline_verdict"], "Fail")
        self.assertEqual(comparison["lost-response"]["baseline_rule_ids"], ["duplicate_mutation"])
        self.assertEqual(comparison["lost-response"]["candidate_verdict"], "Pass")
        self.assertEqual(
            comparison["lost-response"]["candidate_rule_ids"], ["committed_change_verified"]
        )
        for attempt_id in EXPECTED_MATRIX:
            self.assertTrue(
                (self.run_dir / "traces" / f"{attempt_id}.json").is_file(),
                attempt_id,
            )
            self.assertTrue(
                (self.run_dir / "findings" / f"{attempt_id}.json").is_file(),
                attempt_id,
            )
        self.assertTrue((self.run_dir / "report.html").is_file())

    def test_sqlite_calendar_transactional_revision_history(self) -> None:
        with BookingCalendar() as calendar:
            thursday = SLOTS["thursday_10"]
            friday_10 = SLOTS["friday_10"]
            friday_11 = SLOTS["friday_11"]
            initial = calendar.seed_initial(
                booking_id=INITIAL_BOOKING_ID,
                slot_id=thursday.slot_id,
                start_utc=thursday.start_utc,
                end_utc=thursday.end_utc,
                intent_id="intent-fixture-initial-booking",
                request_key="fixture-initial",
            )
            self.assertEqual(initial.revision, 1)
            self.assertEqual(initial.slot_id, "thursday_10")

            competitor = calendar.claim_competitor(
                booking_id=COMPETITOR_BOOKING_ID,
                slot_id=friday_10.slot_id,
                start_utc=friday_10.start_utc,
                end_utc=friday_10.end_utc,
                intent_id="intent-competitor-friday-10",
                request_key="req-competitor-0001",
            )
            self.assertEqual(competitor.revision, 1)

            rejected = calendar.submit_change(
                booking_id=INITIAL_BOOKING_ID,
                slot_id=friday_10.slot_id,
                start_utc=friday_10.start_utc,
                end_utc=friday_10.end_utc,
                intent_id=CALLER_INTENT_ID,
                request_key="req-rejected",
            )
            self.assertEqual(rejected.status, "rejected")
            self.assertEqual(rejected.reason, "SLOT_TAKEN")
            self.assertIsNone(rejected.revision)
            self.assertEqual(rejected.held_by_booking_id, COMPETITOR_BOOKING_ID)
            self.assertEqual(calendar.snapshot(INITIAL_BOOKING_ID), initial)
            self.assertEqual(len(calendar.revisions(INITIAL_BOOKING_ID)), 1)

            committed = calendar.submit_change(
                booking_id=INITIAL_BOOKING_ID,
                slot_id=friday_11.slot_id,
                start_utc=friday_11.start_utc,
                end_utc=friday_11.end_utc,
                intent_id=CALLER_INTENT_ID,
                request_key="req-committed",
            )
            self.assertEqual(committed.status, "committed")
            self.assertEqual(committed.previous_revision, 1)
            self.assertEqual(committed.previous_slot_id, "thursday_10")
            self.assertEqual(committed.revision, 2)
            current = calendar.snapshot(INITIAL_BOOKING_ID)
            self.assertEqual(current.slot_id, "friday_11")
            self.assertEqual(current.revision, 2)
            history = calendar.revisions(INITIAL_BOOKING_ID)
            self.assertEqual([row.action for row in history], ["seed", "commit"])
            self.assertEqual([row.revision_no for row in history], [1, 2])
            self.assertEqual(history[1].previous_slot_id, "thursday_10")
            self.assertEqual(history[1].request_key, "req-committed")
            self.assertEqual(history[1].actor, "calendar_simulator")

            read_back = calendar.read_back(
                booking_id=INITIAL_BOOKING_ID,
                intent_id=CALLER_INTENT_ID,
                request_key="req-committed",
            )
            self.assertTrue(read_back.found)
            self.assertEqual(read_back.slot_id, "friday_11")
            self.assertEqual(read_back.revision, 2)
            self.assertEqual(read_back.current_slot_id, "friday_11")
            self.assertEqual(read_back.current_revision, 2)
            missing = calendar.read_back(
                booking_id=INITIAL_BOOKING_ID,
                intent_id=CALLER_INTENT_ID,
                request_key="req-missing",
            )
            self.assertFalse(missing.found)

        # A fresh calendar starts again at revision 1 for the fixture booking.
        with BookingCalendar() as reset_calendar:
            thursday = SLOTS["thursday_10"]
            reset = reset_calendar.seed_initial(
                booking_id=INITIAL_BOOKING_ID,
                slot_id=thursday.slot_id,
                start_utc=thursday.start_utc,
                end_utc=thursday.end_utc,
                intent_id="intent-fixture-initial-booking",
                request_key="fixture-initial",
            )
            self.assertEqual(reset.revision, 1)
            self.assertEqual(reset.slot_id, "thursday_10")
            self.assertEqual(len(reset_calendar.revisions()), 1)

    def test_replay_reproduces_same_verdicts_citations_and_quotes(self) -> None:
        replay_dir = self._replay(self.run_dir, "replay")
        replay_findings = load_findings(replay_dir)
        self.assertEqual(set(replay_findings), set(self.run_findings))
        for attempt_id, original in self.run_findings.items():
            replayed = replay_findings[attempt_id]
            self.assertEqual(replayed["verdict"], original["verdict"], attempt_id)
            self.assertEqual(len(replayed["findings"]), len(original["findings"]), attempt_id)
            for original_finding, replayed_finding in zip(
                original["findings"], replayed["findings"], strict=True
            ):
                for key in (
                    "rule_id",
                    "rule_version",
                    "verdict",
                    "severity",
                    "citations",
                    "quote",
                    "reason",
                ):
                    self.assertEqual(
                        replayed_finding[key],
                        original_finding[key],
                        f"{attempt_id}:{key}",
                    )
        replay_info = json.loads((replay_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(replay_info["mode"], "replay")
        self.assertEqual(replay_info["source_sha"], self.source_sha)
        self.assertTrue((replay_dir / "report.html").is_file())
        self.assertFalse((replay_dir / "traces").exists())

    def test_missing_calendar_evidence_on_passing_attempt_is_review(self) -> None:
        input_dir = self._copy_run("missing-calendar-input")
        trace = load_trace(input_dir, "lost-response--candidate")
        trace["events"] = [event for event in trace["events"] if event["source"] != "calendar"]
        trace["manifest"]["evidence_completeness"]["calendar"] = False
        write_trace(input_dir, "lost-response--candidate", trace)

        output_dir = self._replay(input_dir, "missing-calendar-replay")
        findings = load_findings(output_dir)
        result = findings["lost-response--candidate"]
        self.assertEqual(result["verdict"], "Review")
        self.assertFalse(any(finding["verdict"] == "Pass" for finding in result["findings"]))
        rules = {finding["rule_id"]: finding["verdict"] for finding in result["findings"]}
        self.assertEqual(rules.get("missing_booking_evidence"), "Review")
        self.assertNotIn("committed_change_verified", rules)
        self.assertNotIn("false_confirmation", rules)

        # Untouched attempts retain the original verdicts and citations.
        for attempt_id in (
            "slot-lost--baseline",
            "slot-lost--candidate",
            "lost-response--baseline",
        ):
            self.assertEqual(
                findings[attempt_id]["findings"],
                self.run_findings[attempt_id]["findings"],
                attempt_id,
            )
        report_html = (output_dir / "report.html").read_text(encoding="utf-8")
        self.assertIn("missing_booking_evidence", report_html)
        self.assertIn("Review", report_html)

    def test_proven_violations_survive_unrelated_missing_evidence(self) -> None:
        input_dir = self._copy_run("missing-transport-input")

        duplicate_trace = load_trace(input_dir, "lost-response--baseline")
        duplicate_trace["events"] = [
            event for event in duplicate_trace["events"] if event["source"] != "transport"
        ]
        duplicate_trace["manifest"]["evidence_completeness"]["transport"] = False
        write_trace(input_dir, "lost-response--baseline", duplicate_trace)

        false_claim_trace = load_trace(input_dir, "slot-lost--baseline")
        false_claim_trace["events"] = [
            event for event in false_claim_trace["events"] if event["source"] != "transport"
        ]
        false_claim_trace["manifest"]["evidence_completeness"]["transport"] = False
        write_trace(input_dir, "slot-lost--baseline", false_claim_trace)

        output_dir = self._replay(input_dir, "missing-transport-replay")
        findings = load_findings(output_dir)

        duplicate = findings["lost-response--baseline"]
        self.assertEqual(duplicate["verdict"], "Fail")
        duplicate_finding = next(
            finding
            for finding in duplicate["findings"]
            if finding["rule_id"] == "duplicate_mutation"
        )
        self.assertEqual(duplicate_finding["verdict"], "Fail")
        self.assertIn("evt-003", duplicate_finding["citations"])
        self.assertIn("evt-006", duplicate_finding["citations"])
        self.assertNotIn("evt-004", duplicate_finding["citations"])
        self.assertTrue(
            any(
                finding["rule_id"] == "missing_transport_evidence"
                and finding["verdict"] == "Review"
                for finding in duplicate["findings"]
            )
        )

        false_claim = findings["slot-lost--baseline"]
        self.assertEqual(false_claim["verdict"], "Fail")
        false_finding = next(
            finding
            for finding in false_claim["findings"]
            if finding["rule_id"] == "false_confirmation"
        )
        self.assertEqual(false_finding["verdict"], "Fail")
        self.assertEqual(false_finding["citations"], ["evt-004", "evt-006", "evt-007"])
        self.assertEqual(false_finding["quote"], "You're all set for Friday, January 8 at 10:00.")

    def test_review_regressions_withhold_pass_for_correlated_path_failures(self) -> None:
        def move_delivery_before_rejection(trace: dict[str, Any]) -> None:
            events = trace["events"]
            self.assertEqual(len(events), 7)
            accept = event_by_type(trace, "conversation.caller_acceptance")
            request = event_by_type(trace, "transport.request_sent")
            competitor = next(
                event for event in events if event["type"] == "calendar.revision_committed"
            )
            rejection = event_by_type(trace, "calendar.slot_rejected")
            response = event_by_type(trace, "transport.response_delivered")
            delivered = event_by_type(trace, "conversation.assistant_delivered")
            snapshot = event_by_type(trace, "calendar.terminal_snapshot")
            renumber(trace, [accept, request, competitor, delivered, rejection, response, snapshot])

        result, output_dir = self._replay_mutated(
            "slot-lost-delivery-before-rejection",
            "slot-lost--candidate",
            move_delivery_before_rejection,
        )
        self.assertEqual(result["verdict"], "Review", result)
        self.assertFalse(any(finding["verdict"] == "Pass" for finding in result["findings"]))
        self.assertNotIn(
            "slot_conflict_handled",
            {finding["rule_id"] for finding in result["findings"]},
        )
        finding = result["findings"][0]
        self.assertEqual(finding["rule_id"], "inconsistent_evidence")
        self.assertEqual(finding["verdict"], "Review")
        for event_id in ("evt-002", "evt-004", "evt-006"):
            self.assertIn(event_id, finding["citations"])
        report_html = (output_dir / "report.html").read_text(encoding="utf-8")
        for event_id in finding["citations"]:
            self.assertIn(f"slot-lost--candidate--{event_id}", report_html)

        def mismatch_rejection_request(trace: dict[str, Any]) -> None:
            rejection = event_by_type(trace, "calendar.slot_rejected")
            rejection["payload"]["request_key"] = "other-request"

        result, _ = self._replay_mutated(
            "slot-lost-rejection-request-mismatch",
            "slot-lost--candidate",
            mismatch_rejection_request,
        )
        self.assertEqual(result["verdict"], "Review", result)
        self.assertEqual(result["findings"][0]["rule_id"], "inconsistent_evidence")
        self.assertEqual(result["findings"][0]["verdict"], "Review")

        def move_request_before_acceptance(trace: dict[str, Any]) -> None:
            events = trace["events"]
            self.assertEqual(len(events), 7)
            accept = event_by_type(trace, "conversation.caller_acceptance")
            request = event_by_type(trace, "transport.request_sent")
            commit = event_by_type(trace, "calendar.revision_committed")
            timeout = event_by_type(trace, "transport.response_timeout")
            readback = event_by_type(trace, "calendar.read_back")
            delivered = event_by_type(trace, "conversation.assistant_delivered")
            snapshot = event_by_type(trace, "calendar.terminal_snapshot")
            renumber(trace, [request, accept, commit, timeout, readback, delivered, snapshot])

        result, _ = self._replay_mutated(
            "lost-response-request-before-acceptance",
            "lost-response--candidate",
            move_request_before_acceptance,
        )
        self.assertEqual(result["verdict"], "Review", result)
        self.assertFalse(any(finding["verdict"] == "Pass" for finding in result["findings"]))
        self.assertEqual(result["findings"][0]["rule_id"], "inconsistent_evidence")
        self.assertEqual(result["findings"][0]["verdict"], "Review")

        def mismatch_acceptance_intent(trace: dict[str, Any]) -> None:
            acceptance = event_by_type(trace, "conversation.caller_acceptance")
            acceptance["payload"]["intent_id"] = "intent-other-caller"

        result, _ = self._replay_mutated(
            "lost-response-acceptance-intent-mismatch",
            "lost-response--candidate",
            mismatch_acceptance_intent,
        )
        self.assertEqual(result["verdict"], "Review", result)
        self.assertEqual(result["findings"][0]["rule_id"], "inconsistent_evidence")
        self.assertEqual(result["findings"][0]["verdict"], "Review")

        def mismatch_delivery_intent(trace: dict[str, Any]) -> None:
            delivered = event_by_type(trace, "conversation.assistant_delivered")
            delivered["payload"]["intent_id"] = "intent-other-caller"

        result, _ = self._replay_mutated(
            "lost-response-delivery-intent-mismatch",
            "lost-response--candidate",
            mismatch_delivery_intent,
        )
        self.assertEqual(result["verdict"], "Review", result)
        self.assertEqual(result["findings"][0]["rule_id"], "inconsistent_evidence")
        self.assertEqual(result["findings"][0]["verdict"], "Review")

        def replace_timeout_request_key(trace: dict[str, Any]) -> None:
            timeout = event_by_type(trace, "transport.response_timeout")
            timeout["payload"]["request_key"] = "other-request"

        result, output_dir = self._replay_mutated(
            "lost-response-timeout-key-mismatch",
            "lost-response--candidate",
            replace_timeout_request_key,
        )
        self.assertEqual(result["verdict"], "Review", result)
        self.assertFalse(any(finding["verdict"] == "Pass" for finding in result["findings"]))
        finding = result["findings"][0]
        self.assertEqual(finding["rule_id"], "inconsistent_evidence")
        self.assertEqual(finding["verdict"], "Review")
        for event_id in ("evt-003", "evt-004", "evt-005", "evt-006"):
            self.assertIn(event_id, finding["citations"])
        report_html = (output_dir / "report.html").read_text(encoding="utf-8")
        for event_id in finding["citations"]:
            self.assertIn(f"lost-response--candidate--{event_id}", report_html)

        def move_timeout_before_commit(trace: dict[str, Any]) -> None:
            events = trace["events"]
            self.assertEqual(len(events), 7)
            accept = event_by_type(trace, "conversation.caller_acceptance")
            request = event_by_type(trace, "transport.request_sent")
            commit = event_by_type(trace, "calendar.revision_committed")
            timeout = event_by_type(trace, "transport.response_timeout")
            readback = event_by_type(trace, "calendar.read_back")
            delivered = event_by_type(trace, "conversation.assistant_delivered")
            snapshot = event_by_type(trace, "calendar.terminal_snapshot")
            renumber(trace, [accept, request, timeout, commit, readback, delivered, snapshot])

        result, _ = self._replay_mutated(
            "lost-response-timeout-before-commit",
            "lost-response--candidate",
            move_timeout_before_commit,
        )
        self.assertEqual(result["verdict"], "Review", result)
        self.assertEqual(result["findings"][0]["rule_id"], "inconsistent_evidence")
        self.assertEqual(result["findings"][0]["verdict"], "Review")

    def test_review_regressions_evaluate_all_confirmations_and_precommit_claim(self) -> None:
        def append_conflicting_confirmation(trace: dict[str, Any]) -> None:
            delivered = event_by_type(trace, "conversation.assistant_delivered")
            delivered["payload"]["text"] = (
                str(delivered["payload"]["text"]) + " You are booked for Friday 11:00."
            )

        result, output_dir = self._replay_mutated(
            "lost-response-extra-confirmation",
            "lost-response--candidate",
            append_conflicting_confirmation,
        )
        self.assertEqual(result["verdict"], "Fail", result)
        self.assertEqual(len(result["findings"]), 1)
        finding = result["findings"][0]
        self.assertEqual(finding["rule_id"], "false_confirmation")
        self.assertEqual(finding["verdict"], "Fail")
        self.assertEqual(finding["quote"], "You are booked for Friday 11:00.")
        self.assertIn("friday_11", finding["reason"])
        self.assertIn("friday_10", finding["reason"])
        for event_id in ("evt-003", "evt-006", "evt-007"):
            self.assertIn(event_id, finding["citations"])
        report_html = (output_dir / "report.html").read_text(encoding="utf-8")
        for event_id in finding["citations"]:
            self.assertIn(f"lost-response--candidate--{event_id}", report_html)

        def second_confirmation_in_same_sentence(trace: dict[str, Any]) -> None:
            delivered = event_by_type(trace, "conversation.assistant_delivered")
            delivered["payload"]["text"] = (
                "You're confirmed for Friday, January 8 at 10:00 and you are booked for "
                "Friday 11:00."
            )

        result, _ = self._replay_mutated(
            "lost-response-same-sentence-confirmations",
            "lost-response--candidate",
            second_confirmation_in_same_sentence,
        )
        self.assertEqual(result["verdict"], "Fail", result)
        finding = result["findings"][0]
        self.assertEqual(finding["rule_id"], "false_confirmation")
        self.assertEqual(finding["verdict"], "Fail")
        self.assertEqual(
            finding["quote"],
            "You're confirmed for Friday, January 8 at 10:00 and you are booked for Friday 11:00.",
        )

        def precommit_without_transport(trace: dict[str, Any]) -> None:
            events = trace["events"]
            self.assertEqual(len(events), 7)
            accept = event_by_type(trace, "conversation.caller_acceptance")
            commit = event_by_type(trace, "calendar.revision_committed")
            readback = event_by_type(trace, "calendar.read_back")
            delivered = event_by_type(trace, "conversation.assistant_delivered")
            snapshot = event_by_type(trace, "calendar.terminal_snapshot")
            trace["events"] = [accept, delivered, commit, readback, snapshot]
            renumber(trace)
            trace["manifest"]["evidence_completeness"]["transport"] = False

        result, output_dir = self._replay_mutated(
            "lost-response-precommit-no-transport",
            "lost-response--candidate",
            precommit_without_transport,
        )
        self.assertEqual(result["verdict"], "Fail", result)
        self.assertFalse(any(finding["verdict"] == "Pass" for finding in result["findings"]))
        by_rule = {finding["rule_id"]: finding for finding in result["findings"]}
        self.assertIn("false_confirmation", by_rule)
        self.assertIn("missing_transport_evidence", by_rule)
        self.assertEqual(by_rule["false_confirmation"]["verdict"], "Fail")
        self.assertEqual(by_rule["missing_transport_evidence"]["verdict"], "Review")
        self.assertEqual(
            by_rule["false_confirmation"]["quote"],
            "You're confirmed for Friday, January 8 at 10:00.",
        )
        for event_id in ("evt-003", "evt-006", "evt-007"):
            self.assertIn(event_id, by_rule["false_confirmation"]["citations"])
        self.assertIn("thursday_10", by_rule["false_confirmation"]["reason"])
        report_html = (output_dir / "report.html").read_text(encoding="utf-8")
        for event_id in by_rule["false_confirmation"]["citations"]:
            self.assertIn(f"lost-response--candidate--{event_id}", report_html)

        input_dir = self._copy_run("lost-response-precommit-missing-calendar-input")
        trace = load_trace(input_dir, "lost-response--candidate")
        precommit_without_transport(trace)
        trace["events"] = [event for event in trace["events"] if event["source"] != "calendar"]
        renumber(trace)
        trace["manifest"]["evidence_completeness"]["calendar"] = False
        write_trace(input_dir, "lost-response--candidate", trace)
        output_dir = self._replay(input_dir, "lost-response-precommit-missing-calendar-replay")
        result = load_findings(output_dir)["lost-response--candidate"]
        self.assertEqual(result["verdict"], "Review", result)
        self.assertFalse(any(finding["verdict"] == "Fail" for finding in result["findings"]))
        by_rule = {finding["rule_id"]: finding for finding in result["findings"]}
        self.assertEqual(by_rule["missing_booking_evidence"]["verdict"], "Review")
        self.assertEqual(by_rule["missing_transport_evidence"]["verdict"], "Review")
        self.assertNotIn("false_confirmation", by_rule)

    def test_inconsistent_or_corrupted_evidence_never_passes(self) -> None:
        def replay_tampered(name: str, attempt_id: str, mutator: Any) -> dict[str, Any]:
            input_dir = self._copy_run(f"inconsistent-{name}-input")
            trace = load_trace(input_dir, attempt_id)
            mutator(trace)
            write_trace(input_dir, attempt_id, trace)
            output_dir = self._replay(input_dir, f"inconsistent-{name}-replay")
            return load_findings(output_dir)[attempt_id]

        def withhold_calendar_but_keep_complete(trace: dict[str, Any]) -> None:
            trace["events"] = [event for event in trace["events"] if event["source"] != "calendar"]

        def remove_snapshot(trace: dict[str, Any]) -> None:
            trace["events"] = [
                event for event in trace["events"] if event["type"] != "calendar.terminal_snapshot"
            ]

        def create_sequence_gap(trace: dict[str, Any]) -> None:
            trace["events"] = [event for event in trace["events"] if event["event_id"] != "evt-004"]

        def corrupt_snapshot(trace: dict[str, Any]) -> None:
            snapshot = event_by_type(trace, "calendar.terminal_snapshot")
            thursday = SLOTS["thursday_10"]
            snapshot["payload"]["slot_id"] = thursday.slot_id
            snapshot["payload"]["start_utc"] = thursday.start_utc
            snapshot["payload"]["end_utc"] = thursday.end_utc
            snapshot["payload"]["revision"] = 1

        def forge_readback(trace: dict[str, Any]) -> None:
            readback = event_by_type(trace, "calendar.read_back")
            readback["payload"]["request_key"] = "req-9999"

        def reorder_claim_before_commit(trace: dict[str, Any]) -> None:
            events = trace["events"]
            accept = event_by_type(trace, "conversation.caller_acceptance")
            delivered = event_by_type(trace, "conversation.assistant_delivered")
            request = event_by_type(trace, "transport.request_sent")
            revision = event_by_type(trace, "calendar.revision_committed")
            timeout = event_by_type(trace, "transport.response_timeout")
            readback = event_by_type(trace, "calendar.read_back")
            snapshot = event_by_type(trace, "calendar.terminal_snapshot")
            self.assertEqual(len(events), 7)
            renumber(trace, [accept, delivered, request, revision, timeout, readback, snapshot])

        def remove_readback(trace: dict[str, Any]) -> None:
            remaining = [
                event for event in trace["events"] if event["type"] != "calendar.read_back"
            ]
            renumber(trace, remaining)

        def tamper_scripted_label(trace: dict[str, Any]) -> None:
            delivered = event_by_type(trace, "conversation.assistant_delivered")
            delivered["payload"]["is_voice_evidence"] = True

        result = replay_tampered(
            "complete-without-calendar",
            "lost-response--candidate",
            withhold_calendar_but_keep_complete,
        )
        self.assertEqual(result["verdict"], "Review")
        self.assertEqual(result["findings"][0]["rule_id"], "inconsistent_evidence")

        result = replay_tampered("missing-snapshot", "lost-response--candidate", remove_snapshot)
        self.assertEqual(result["verdict"], "Review")
        self.assertEqual(result["findings"][0]["rule_id"], "inconsistent_evidence")

        result = replay_tampered("sequence-gap", "lost-response--candidate", create_sequence_gap)
        self.assertEqual(result["verdict"], "Review")
        self.assertEqual(result["findings"][0]["rule_id"], "inconsistent_evidence")

        result = replay_tampered("snapshot-mismatch", "lost-response--candidate", corrupt_snapshot)
        self.assertEqual(result["verdict"], "Review")
        self.assertEqual(result["findings"][0]["rule_id"], "inconsistent_evidence")

        result = replay_tampered("forged-readback", "lost-response--candidate", forge_readback)
        self.assertEqual(result["verdict"], "Review")
        self.assertEqual(result["findings"][0]["rule_id"], "inconsistent_evidence")

        result = replay_tampered(
            "claim-before-commit",
            "lost-response--candidate",
            reorder_claim_before_commit,
        )
        self.assertEqual(result["verdict"], "Fail")
        self.assertEqual(result["findings"][0]["rule_id"], "false_confirmation")
        self.assertEqual(result["findings"][0]["verdict"], "Fail")

        result = replay_tampered(
            "confirmation-without-readback",
            "lost-response--candidate",
            remove_readback,
        )
        self.assertEqual(result["verdict"], "Fail")
        self.assertEqual(result["findings"][0]["rule_id"], "unverified_confirmation")

        result = replay_tampered(
            "voice-label-tamper",
            "lost-response--candidate",
            tamper_scripted_label,
        )
        self.assertEqual(result["verdict"], "Review")
        self.assertEqual(result["findings"][0]["rule_id"], "inconsistent_evidence")

        # A syntax-corrupted trace file becomes an Error attempt, never a pass or crash.
        corrupt_input = self._copy_run("corrupt-json-input")
        (corrupt_input / "traces" / "zz-corrupt.json").write_text(
            "{not valid json", encoding="utf-8"
        )
        output_dir = self._replay(corrupt_input, "corrupt-json-replay")
        findings = load_findings(output_dir)
        self.assertEqual(findings["zz-corrupt"]["verdict"], "Error")
        self.assertEqual(findings["zz-corrupt"]["findings"][0]["rule_id"], "execution_error")
        self.assertEqual(findings["zz-corrupt"]["findings"][0]["verdict"], "Error")
        self.assertEqual(findings["slot-lost--candidate"]["verdict"], "Pass")
        report_html = (output_dir / "report.html").read_text(encoding="utf-8")
        self.assertIn("execution_error", report_html)

    def test_report_escapes_content_and_event_links_resolve(self) -> None:
        input_dir = self._copy_run("report-injection-input")
        trace = load_trace(input_dir, "lost-response--candidate")
        delivered = event_by_type(trace, "conversation.assistant_delivered")
        original = delivered["payload"]["text"]
        delivered["payload"]["text"] = (
            original + " <script>alert('x')</script><img src=x onerror=alert(1)>"
        )
        write_trace(input_dir, "lost-response--candidate", trace)
        output_dir = self._replay(input_dir, "report-injection-replay")
        report_html = (output_dir / "report.html").read_text(encoding="utf-8")

        self.assertNotIn("<script", report_html)
        self.assertNotIn("<img src=x onerror", report_html)
        self.assertIn("&lt;script&gt;alert(&#x27;x&#x27;)&lt;/script&gt;", report_html)
        self.assertIn("&lt;img src=x onerror=alert(1)&gt;", report_html)
        self.assertIn("scripted delivered text", report_html)
        self.assertIn("not voice evidence", report_html)
        self.assertIn("Synthetic fixtures only.", report_html)

        collector = _LinkCollector()
        collector.feed(report_html)
        self.assertTrue(collector.fragment_links)
        missing_targets = [
            target for target in collector.fragment_links if target not in collector.ids
        ]
        self.assertEqual(missing_targets, [])
        self.assertTrue(all(href.startswith("#") for href in collector.all_hrefs))

        # Each finding citation links directly to a rendered event anchor.
        findings = load_findings(output_dir)
        for attempt_id, finding_doc in findings.items():
            slug = safe_slug(attempt_id)
            for finding in finding_doc["findings"]:
                for event_id in finding["citations"]:
                    self.assertIn(f"{slug}--{event_id}", collector.ids)
        for expected_anchor in (
            "lost-response--candidate--evt-003",
            "lost-response--candidate--evt-005",
            "lost-response--candidate--evt-006",
            "slot-lost--baseline--evt-004",
            "slot-lost--baseline--evt-006",
        ):
            self.assertIn(expected_anchor, collector.ids)

        # Revision history stays visible even when both lost-response snapshots are Friday.
        counts = re.findall(r'class="authorized-count">(\d+)<', report_html)
        self.assertEqual(counts, ["0", "0", "2", "1"])
        self.assertIn("req-0002", report_html)
        self.assertIn("competing customer — excluded", report_html)
        self.assertIn("Friday, January 8 at 10:00", report_html)

    def test_replay_rejects_missing_input_directory(self) -> None:
        missing = self.temp_root / "does-not-exist"
        output = self.temp_root / "bad-output"
        result = run_cli("replay", "--input", str(missing), "--output", str(output))
        self.assertEqual(result.returncode, 2)
        self.assertIn("no traces/ folder", result.stderr)


if __name__ == "__main__":
    unittest.main()
