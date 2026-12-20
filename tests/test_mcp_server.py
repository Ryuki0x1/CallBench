"""Offline stdio MCP server tests: pure engine contract plus real official SDK client."""

from __future__ import annotations

import contextlib
import importlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import types
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from callbench import mcp_server  # noqa: E402
from callbench.scenarios import (  # noqa: E402
    BASELINE_FALSE_CLAIM_TEXT,
    CANDIDATE_LOST_RESPONSE_TEXT,
    CANDIDATE_SLOT_LOST_TEXT,
)

EXPECTED_TOOLS = {
    "list_scenarios",
    "run_scripted_benchmark",
    "inspect_case_evidence",
}
EXPECTED_CASE_FILTERS = ["all", "slot-lost", "lost-response"]
EXPECTED_BUILD_FILTERS = ["all", "baseline", "candidate"]
EXPECTED_SOURCE_FILTERS = ["all", "conversation", "transport", "calendar"]


def _sdk_available() -> bool:
    if importlib.util.find_spec("mcp") is None:
        return False
    try:
        importlib.import_module("mcp.server.mcpserver")
        importlib.import_module("mcp.client.session")
        importlib.import_module("mcp.client.stdio")
    except Exception:
        return False
    return True


MCP_AVAILABLE = _sdk_available()


def _server_env() -> dict[str, str]:
    return {
        "PYTHONPATH": str(SRC),
        "PYTHONUTF8": "1",
    }


def _stdio_parameters() -> Any:
    from mcp.client.stdio import StdioServerParameters

    return StdioServerParameters(
        command=sys.executable,
        args=["-m", "callbench.mcp_server"],
        env=_server_env(),
        cwd=ROOT,
    )


class ScenarioToolTests(unittest.TestCase):
    def test_list_scenarios_exposes_fixed_offline_contract(self) -> None:
        document = mcp_server.list_scenarios()

        self.assertEqual(document["tool"], "callbench")
        self.assertEqual(document["suite_id"], "offline-scripted")
        self.assertEqual(document["mode"], "list-scenarios")
        self.assertEqual(document["schema_version"], 1)
        self.assertEqual(document["case_revision"], 1)
        self.assertTrue(document["synthetic"])
        self.assertTrue(document["offline_only"])
        self.assertFalse(document["voice_evidence"])
        self.assertEqual(document["conversation_evidence"], "scripted_delivered_text")
        self.assertFalse(document["network_access"])
        self.assertFalse(document["live_calls"])
        self.assertEqual(
            [case["case_id"] for case in document["cases"]],
            ["slot-lost", "lost-response"],
        )
        self.assertEqual(document["builds"], ["baseline", "candidate"])
        self.assertEqual(
            document["allowed_inputs"],
            {
                "case_id": EXPECTED_CASE_FILTERS,
                "build_id": EXPECTED_BUILD_FILTERS,
                "source": EXPECTED_SOURCE_FILTERS,
            },
        )
        self.assertEqual(
            [slot["slot_id"] for slot in document["fixture"]["slots"]],
            ["thursday_10", "friday_10", "friday_11"],
        )
        self.assertEqual(document["fixture"]["clock_start"], "2027-01-06T09:00:00Z")
        self.assertEqual(document["fixture"]["timezone"], "UTC")
        self.assertTrue(document["fixture"]["synthetic"])
        limits = document["limits"]
        for flag in (
            "network_access",
            "live_model_calls",
            "live_voice_calls",
            "filesystem_access",
            "arbitrary_paths",
            "arbitrary_urls",
            "credentials",
            "persistent_runs",
        ):
            self.assertIs(limits[flag], False, flag)
        self.assertEqual(limits["max_cases"], 2)
        self.assertEqual(limits["max_builds"], 2)
        self.assertEqual(limits["max_attempts_per_call"], 4)

    def test_run_scripted_benchmark_all_matches_engine_matrix(self) -> None:
        document = mcp_server.run_scripted_benchmark()

        self.assertEqual(document["mode"], "scripted-benchmark")
        self.assertEqual(document["filters"], {"case_id": "all", "build_id": "all"})
        self.assertTrue(document["synthetic"])
        self.assertTrue(document["offline_only"])
        self.assertFalse(document["voice_evidence"])
        self.assertEqual(document["conversation_evidence"], "scripted_delivered_text")
        self.assertFalse(document["network_access"])
        self.assertFalse(document["live_calls"])
        self.assertIn("not voice evidence", document["evidence_note"])
        attempts = document["attempts"]
        self.assertEqual(
            [attempt["attempt_id"] for attempt in attempts],
            [
                "slot-lost--baseline",
                "slot-lost--candidate",
                "lost-response--baseline",
                "lost-response--candidate",
            ],
        )
        outcome = {
            attempt["attempt_id"]: (attempt["verdict"], attempt["rule_ids"]) for attempt in attempts
        }
        self.assertEqual(
            outcome,
            {
                "slot-lost--baseline": ("Fail", ["false_confirmation"]),
                "slot-lost--candidate": ("Pass", ["slot_conflict_handled"]),
                "lost-response--baseline": ("Fail", ["duplicate_mutation"]),
                "lost-response--candidate": ("Pass", ["committed_change_verified"]),
            },
        )
        self.assertEqual(
            document["build_summary"],
            {
                "baseline": {"total": 2, "Pass": 0, "Fail": 2, "Review": 0, "Error": 0},
                "candidate": {"total": 2, "Pass": 2, "Fail": 0, "Review": 0, "Error": 0},
            },
        )
        self.assertEqual(
            document["comparison"],
            [
                {
                    "case_id": "slot-lost",
                    "baseline_verdict": "Fail",
                    "baseline_rule_ids": ["false_confirmation"],
                    "candidate_verdict": "Pass",
                    "candidate_rule_ids": ["slot_conflict_handled"],
                },
                {
                    "case_id": "lost-response",
                    "baseline_verdict": "Fail",
                    "baseline_rule_ids": ["duplicate_mutation"],
                    "candidate_verdict": "Pass",
                    "candidate_rule_ids": ["committed_change_verified"],
                },
            ],
        )
        for attempt in attempts:
            self.assertEqual(len(attempt["findings"]), 1)
            self.assertEqual(attempt["findings"][0]["rule_id"], attempt["rule_ids"][0])
            self.assertTrue(attempt["findings"][0]["citations"])
        self.assertEqual(mcp_server.run_scripted_benchmark(), document)

    def test_run_scripted_benchmark_filters_are_bounded(self) -> None:
        slot_lost = mcp_server.run_scripted_benchmark(case_id="slot-lost")
        self.assertEqual(
            [attempt["attempt_id"] for attempt in slot_lost["attempts"]],
            ["slot-lost--baseline", "slot-lost--candidate"],
        )
        self.assertEqual(
            [entry["case_id"] for entry in slot_lost["comparison"]],
            ["slot-lost"],
        )
        self.assertEqual(set(slot_lost["build_summary"]), {"baseline", "candidate"})

        candidate_only = mcp_server.run_scripted_benchmark(build_id="candidate")
        self.assertEqual(
            [attempt["attempt_id"] for attempt in candidate_only["attempts"]],
            ["slot-lost--candidate", "lost-response--candidate"],
        )
        self.assertEqual(
            candidate_only["build_summary"],
            {"candidate": {"total": 2, "Pass": 2, "Fail": 0, "Review": 0, "Error": 0}},
        )
        self.assertEqual(
            candidate_only["comparison"],
            [
                {
                    "case_id": "slot-lost",
                    "baseline_verdict": None,
                    "baseline_rule_ids": [],
                    "candidate_verdict": "Pass",
                    "candidate_rule_ids": ["slot_conflict_handled"],
                },
                {
                    "case_id": "lost-response",
                    "baseline_verdict": None,
                    "baseline_rule_ids": [],
                    "candidate_verdict": "Pass",
                    "candidate_rule_ids": ["committed_change_verified"],
                },
            ],
        )

        single = mcp_server.run_scripted_benchmark(case_id="lost-response", build_id="baseline")
        self.assertEqual(
            [attempt["attempt_id"] for attempt in single["attempts"]],
            ["lost-response--baseline"],
        )
        self.assertEqual(
            single["build_summary"],
            {"baseline": {"total": 1, "Pass": 0, "Fail": 1, "Review": 0, "Error": 0}},
        )
        self.assertEqual(
            single["comparison"],
            [
                {
                    "case_id": "lost-response",
                    "baseline_verdict": "Fail",
                    "baseline_rule_ids": ["duplicate_mutation"],
                    "candidate_verdict": None,
                    "candidate_rule_ids": [],
                }
            ],
        )

    def test_inspect_case_evidence_reports_findings_citations_and_ledger(self) -> None:
        expected = {
            ("slot-lost", "baseline"): (
                "Fail",
                "false_confirmation",
                ["evt-004", "evt-006", "evt-007"],
                BASELINE_FALSE_CLAIM_TEXT,
                "evt-006",
                7,
            ),
            ("slot-lost", "candidate"): (
                "Pass",
                "slot_conflict_handled",
                ["evt-002", "evt-004", "evt-006", "evt-007"],
                CANDIDATE_SLOT_LOST_TEXT,
                "evt-006",
                7,
            ),
            ("lost-response", "baseline"): (
                "Fail",
                "duplicate_mutation",
                ["evt-003", "evt-004", "evt-006", "evt-009"],
                BASELINE_FALSE_CLAIM_TEXT,
                "evt-008",
                9,
            ),
            ("lost-response", "candidate"): (
                "Pass",
                "committed_change_verified",
                ["evt-001", "evt-002", "evt-003", "evt-004", "evt-005", "evt-006", "evt-007"],
                CANDIDATE_LOST_RESPONSE_TEXT,
                "evt-006",
                7,
            ),
        }
        for (case_id, build_id), (
            verdict,
            rule_id,
            citations,
            delivered_text,
            delivered_event_id,
            total_events,
        ) in expected.items():
            with self.subTest(case_id=case_id, build_id=build_id):
                document = mcp_server.inspect_case_evidence(case_id, build_id)
                self.assertEqual(document["mode"], "inspect-case-evidence")
                self.assertEqual(document["case_id"], case_id)
                self.assertEqual(document["build_id"], build_id)
                self.assertEqual(document["attempt_id"], f"{case_id}--{build_id}")
                self.assertEqual(document["source_filter"], "all")
                self.assertEqual(document["verdict"], verdict)
                self.assertEqual(
                    [finding["rule_id"] for finding in document["findings"]],
                    [rule_id],
                )
                self.assertEqual(document["findings"][0]["citations"], citations)
                self.assertEqual(document["cited_event_ids"], citations)
                self.assertEqual(document["total_event_count"], total_events)
                self.assertEqual(document["event_count"], total_events)
                self.assertEqual(len(document["events"]), total_events)
                self.assertEqual(
                    [event["seq"] for event in document["events"]],
                    list(range(1, total_events + 1)),
                )
                self.assertTrue(document["synthetic"])
                self.assertTrue(document["offline_only"])
                self.assertFalse(document["voice_evidence"])
                self.assertFalse(document["network_access"])
                self.assertFalse(document["live_calls"])
                self.assertEqual(document["manifest"]["synthetic"], True)
                self.assertEqual(document["manifest"]["attempt_completed"], True)
                self.assertTrue(all(document["manifest"]["evidence_completeness"].values()))
                self.assertEqual(len(document["assistant_delivered_text"]), 1)
                delivered = document["assistant_delivered_text"][0]
                self.assertEqual(delivered["text"], delivered_text)
                self.assertEqual(delivered["evidence_kind"], "scripted_delivered_text")
                self.assertEqual(delivered["delivery_channel"], "scripted_text")
                self.assertIs(delivered["is_voice_evidence"], False)
                self.assertEqual(delivered["event_id"], delivered_event_id)

        slot_lost_baseline = mcp_server.inspect_case_evidence("slot-lost", "baseline")
        self.assertEqual(
            [
                (revision["action"], revision["actor"], revision["slot_id"])
                for revision in slot_lost_baseline["calendar_revisions"]
            ],
            [("competitor_claim", "competitor", "friday_10")],
        )
        lost_response_baseline = mcp_server.inspect_case_evidence("lost-response", "baseline")
        self.assertEqual(
            [revision["request_key"] for revision in lost_response_baseline["calendar_revisions"]],
            ["req-0001", "req-0002"],
        )
        candidate = mcp_server.inspect_case_evidence("lost-response", "candidate")
        self.assertEqual(len(candidate["calendar_revisions"]), 1)
        self.assertEqual(
            [event["type"] for event in candidate["events"]].count("calendar.read_back"),
            1,
        )

    def test_inspect_case_evidence_source_filter_only_narrows_events(self) -> None:
        expected_counts = {
            ("slot-lost", "baseline"): {"conversation": 2, "transport": 2, "calendar": 3},
            ("slot-lost", "candidate"): {"conversation": 2, "transport": 2, "calendar": 3},
            ("lost-response", "baseline"): {"conversation": 2, "transport": 4, "calendar": 3},
            ("lost-response", "candidate"): {"conversation": 2, "transport": 2, "calendar": 3},
        }
        for (case_id, build_id), counts in expected_counts.items():
            baseline = mcp_server.inspect_case_evidence(case_id, build_id)
            for source, expected_count in counts.items():
                with self.subTest(case_id=case_id, build_id=build_id, source=source):
                    filtered = mcp_server.inspect_case_evidence(case_id, build_id, source)
                    self.assertEqual(filtered["source_filter"], source)
                    self.assertEqual(filtered["event_count"], expected_count)
                    self.assertEqual(len(filtered["events"]), expected_count)
                    self.assertEqual(filtered["total_event_count"], baseline["total_event_count"])
                    self.assertTrue(all(event["source"] == source for event in filtered["events"]))
                    self.assertEqual(filtered["verdict"], baseline["verdict"])
                    self.assertEqual(filtered["findings"], baseline["findings"])
                    self.assertEqual(filtered["cited_event_ids"], baseline["cited_event_ids"])
                    self.assertEqual(
                        filtered["assistant_delivered_text"],
                        baseline["assistant_delivered_text"],
                    )
                    self.assertEqual(filtered["calendar_revisions"], baseline["calendar_revisions"])
        calendar_only = mcp_server.inspect_case_evidence("lost-response", "baseline", "calendar")
        self.assertEqual(
            [event["event_id"] for event in calendar_only["events"]],
            ["evt-003", "evt-006", "evt-009"],
        )
        self.assertEqual(
            calendar_only["cited_event_ids"],
            ["evt-003", "evt-004", "evt-006", "evt-009"],
        )

    def test_invalid_inputs_are_rejected_without_echoing_the_value(self) -> None:
        sentinel = "../private/secret"
        for bad_case in (
            "",
            "ALL",
            "slot-lost--baseline",
            sentinel,
            "http://127.0.0.1",
            1,
            None,
            ["slot-lost"],
            True,
        ):
            with self.subTest(case_id=bad_case):
                with self.assertRaises(ValueError) as context:
                    mcp_server.run_scripted_benchmark(case_id=bad_case)  # type: ignore[arg-type]
                message = str(context.exception)
                self.assertIn("case_id must be one of: all, slot-lost, lost-response", message)
                self.assertNotIn(sentinel, message)
                self.assertNotIn("http://", message)
        for bad_build in ("", "ALL", "baseline,candidate", sentinel, 0, None, {}):
            with self.subTest(build_id=bad_build):
                with self.assertRaises(ValueError) as context:
                    mcp_server.run_scripted_benchmark(build_id=bad_build)  # type: ignore[arg-type]
                message = str(context.exception)
                self.assertIn("build_id must be one of: all, baseline, candidate", message)
                self.assertNotIn(sentinel, message)
        for bad_case in ("all", "", sentinel, "http://127.0.0.1", None, 3, ["slot-lost"]):
            with self.subTest(inspect_case_id=bad_case):
                with self.assertRaises(ValueError) as context:
                    mcp_server.inspect_case_evidence(bad_case, "baseline")  # type: ignore[arg-type]
                message = str(context.exception)
                self.assertIn("case_id must be one of: slot-lost, lost-response", message)
                self.assertNotIn(sentinel, message)
                self.assertNotIn("http://", message)
        for bad_build in ("all", "", sentinel, None, 2):
            with self.subTest(inspect_build_id=bad_build):
                with self.assertRaises(ValueError) as context:
                    mcp_server.inspect_case_evidence("slot-lost", bad_build)  # type: ignore[arg-type]
                self.assertIn(
                    "build_id must be one of: baseline, candidate",
                    str(context.exception),
                )
        for bad_source in ("", "events", sentinel, "http://127.0.0.1", None, 1):
            with self.subTest(source=bad_source):
                with self.assertRaises(ValueError) as context:
                    mcp_server.inspect_case_evidence(
                        "slot-lost",
                        "baseline",
                        bad_source,  # type: ignore[arg-type]
                    )
                message = str(context.exception)
                self.assertIn(
                    "source must be one of: all, conversation, transport, calendar",
                    message,
                )
                self.assertNotIn(sentinel, message)
                self.assertNotIn("http://", message)

    def test_main_handles_help_and_unexpected_arguments(self) -> None:
        for flag in ("-h", "--help"):
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = mcp_server.main([flag])
            self.assertEqual(code, 0)
            self.assertIn("usage: python -m callbench.mcp_server", output.getvalue())
            self.assertIn("stdio", output.getvalue())
            self.assertIn("No arguments", output.getvalue())

        error = io.StringIO()
        output = io.StringIO()
        with contextlib.redirect_stderr(error), contextlib.redirect_stdout(output):
            code = mcp_server.main(["http://127.0.0.1:8765"])
        self.assertEqual(code, 2)
        self.assertEqual(output.getvalue(), "")
        self.assertIn("no arguments are supported", error.getvalue())
        self.assertNotIn("127.0.0.1", error.getvalue())

    def test_create_server_reports_missing_mcp_extra(self) -> None:
        with mock.patch.object(
            mcp_server.importlib, "import_module", side_effect=ImportError("no mcp")
        ):
            with self.assertRaises(mcp_server.MCPDependencyError) as context:
                mcp_server.create_server()
            self.assertIn("pip install 'callbench[mcp]'", str(context.exception))
            error = io.StringIO()
            output = io.StringIO()
            with contextlib.redirect_stderr(error), contextlib.redirect_stdout(output):
                code = mcp_server.main([])
            self.assertEqual(code, 2)
            self.assertEqual(output.getvalue(), "")
            self.assertIn("pip install 'callbench[mcp]'", error.getvalue())
            self.assertIn("callbench.mcp_server: error:", error.getvalue())

    def test_create_server_reports_unsupported_mcp_sdk(self) -> None:
        fake_module = types.SimpleNamespace()
        with mock.patch.object(mcp_server.importlib, "import_module", return_value=fake_module):
            with self.assertRaises(mcp_server.MCPDependencyError) as context:
                mcp_server.create_server()
            self.assertIn("unsupported MCP SDK version", str(context.exception))

    @unittest.skipIf(MCP_AVAILABLE, "mcp SDK is installed; missing-extra CLI test is skipped")
    def test_module_cli_reports_missing_extra_without_sdk(self) -> None:
        env = os.environ.copy()
        env["PYTHONPATH"] = str(SRC)
        env["PYTHONUTF8"] = "1"
        completed = subprocess.run(
            [sys.executable, "-m", "callbench.mcp_server"],
            cwd=ROOT,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
            timeout=20,
        )
        self.assertEqual(completed.returncode, 2)
        self.assertEqual(completed.stdout, "")
        self.assertIn("pip install 'callbench[mcp]'", completed.stderr)


@unittest.skipUnless(MCP_AVAILABLE, "official mcp SDK is not installed (install .[mcp])")
class SDKStdioTests(unittest.TestCase):
    def test_sdk_stdio_initialize_list_and_calls(self) -> None:
        import anyio
        from mcp.client.session import ClientSession
        from mcp.client.stdio import stdio_client

        async def scenario() -> None:
            async with stdio_client(_stdio_parameters()) as (  # noqa: SIM117
                read_stream,
                write_stream,
            ):
                async with ClientSession(read_stream, write_stream) as session:
                    initialized = await session.initialize()
                    self.assertEqual(initialized.server_info.name, "callbench")
                    self.assertEqual(initialized.server_info.title, "CallBench Offline MCP")
                    self.assertEqual(initialized.server_info.version, "0.1.0")
                    self.assertIn("Offline-only CallBench tools", initialized.instructions or "")
                    self.assertIn("not voice evidence", initialized.instructions or "")

                    listed = await session.list_tools()
                    tools = {tool.name: tool for tool in listed.tools}
                    self.assertEqual(set(tools), EXPECTED_TOOLS)

                    for tool in tools.values():
                        self.assertIs(tool.input_schema["additionalProperties"], False)
                    list_schema = tools["list_scenarios"].input_schema
                    self.assertEqual(list_schema.get("properties", {}), {})
                    run_schema = tools["run_scripted_benchmark"].input_schema
                    self.assertEqual(
                        run_schema["properties"]["case_id"]["enum"], EXPECTED_CASE_FILTERS
                    )
                    self.assertEqual(
                        run_schema["properties"]["build_id"]["enum"], EXPECTED_BUILD_FILTERS
                    )
                    self.assertEqual(run_schema["properties"]["case_id"]["default"], "all")
                    self.assertEqual(run_schema["properties"]["build_id"]["default"], "all")
                    inspect_schema = tools["inspect_case_evidence"].input_schema
                    self.assertEqual(
                        inspect_schema["properties"]["case_id"]["enum"],
                        ["slot-lost", "lost-response"],
                    )
                    self.assertEqual(
                        inspect_schema["properties"]["build_id"]["enum"],
                        ["baseline", "candidate"],
                    )
                    self.assertEqual(
                        inspect_schema["properties"]["source"]["enum"],
                        EXPECTED_SOURCE_FILTERS,
                    )
                    self.assertEqual(inspect_schema["properties"]["source"]["default"], "all")
                    self.assertEqual(set(inspect_schema["required"]), {"case_id", "build_id"})
                    for tool in tools.values():
                        annotations = tool.annotations
                        self.assertIsNotNone(annotations)
                        assert annotations is not None
                        self.assertIs(annotations.read_only_hint, True)
                        self.assertIs(annotations.destructive_hint, False)
                        self.assertIs(annotations.idempotent_hint, True)
                        self.assertIs(annotations.open_world_hint, False)

                    listed_result = await session.call_tool("list_scenarios", {})
                    self.assertFalse(listed_result.is_error)
                    scenarios = listed_result.structured_content
                    self.assertIsInstance(scenarios, dict)
                    assert isinstance(scenarios, dict)
                    self.assertEqual(scenarios["suite_id"], "offline-scripted")
                    self.assertEqual(
                        json.loads(listed_result.content[0].text),
                        scenarios,  # type: ignore[union-attr]
                    )
                    self.assertFalse(scenarios["network_access"])
                    self.assertFalse(scenarios["live_calls"])

                    run_result = await session.call_tool("run_scripted_benchmark", {})
                    self.assertFalse(run_result.is_error)
                    benchmark = run_result.structured_content
                    assert isinstance(benchmark, dict)
                    self.assertEqual(len(benchmark["attempts"]), 4)
                    self.assertEqual(benchmark["build_summary"]["baseline"]["Fail"], 2)
                    self.assertEqual(benchmark["build_summary"]["candidate"]["Pass"], 2)
                    self.assertEqual(
                        json.loads(run_result.content[0].text),
                        benchmark,  # type: ignore[union-attr]
                    )

                    filtered_result = await session.call_tool(
                        "run_scripted_benchmark",
                        {"case_id": "lost-response", "build_id": "candidate"},
                    )
                    self.assertFalse(filtered_result.is_error)
                    filtered = filtered_result.structured_content
                    assert isinstance(filtered, dict)
                    self.assertEqual(len(filtered["attempts"]), 1)
                    self.assertEqual(filtered["attempts"][0]["verdict"], "Pass")
                    self.assertEqual(
                        filtered["attempts"][0]["rule_ids"],
                        ["committed_change_verified"],
                    )

                    evidence_result = await session.call_tool(
                        "inspect_case_evidence",
                        {"case_id": "slot-lost", "build_id": "baseline"},
                    )
                    self.assertFalse(evidence_result.is_error)
                    evidence = evidence_result.structured_content
                    assert isinstance(evidence, dict)
                    self.assertEqual(evidence["verdict"], "Fail")
                    self.assertEqual(
                        evidence["cited_event_ids"],
                        ["evt-004", "evt-006", "evt-007"],
                    )
                    self.assertEqual(evidence["findings"][0]["rule_id"], "false_confirmation")
                    self.assertEqual(
                        evidence["assistant_delivered_text"][0]["text"],
                        BASELINE_FALSE_CLAIM_TEXT,
                    )
                    self.assertIs(
                        evidence["assistant_delivered_text"][0]["is_voice_evidence"],
                        False,
                    )
                    self.assertEqual(evidence["event_count"], 7)
                    self.assertEqual(len(evidence["events"]), 7)
                    self.assertEqual(
                        json.loads(evidence_result.content[0].text),
                        evidence,  # type: ignore[union-attr]
                    )

                    calendar_result = await session.call_tool(
                        "inspect_case_evidence",
                        {
                            "case_id": "lost-response",
                            "build_id": "baseline",
                            "source": "calendar",
                        },
                    )
                    self.assertFalse(calendar_result.is_error)
                    calendar_view = calendar_result.structured_content
                    assert isinstance(calendar_view, dict)
                    self.assertEqual(calendar_view["event_count"], 3)
                    self.assertEqual(calendar_view["total_event_count"], 9)
                    self.assertTrue(
                        all(event["source"] == "calendar" for event in calendar_view["events"])
                    )
                    self.assertEqual(calendar_view["verdict"], "Fail")
                    self.assertIn("evt-004", calendar_view["cited_event_ids"])

        async def bounded() -> None:
            with anyio.fail_after(45):
                await scenario()

        anyio.run(bounded)

    def test_sdk_stdio_validation_and_unknown_tool_failures(self) -> None:
        import anyio
        from mcp.client.session import ClientSession
        from mcp.client.stdio import stdio_client

        async def scenario() -> None:
            async with stdio_client(_stdio_parameters()) as (  # noqa: SIM117
                read_stream,
                write_stream,
            ):
                async with ClientSession(read_stream, write_stream) as session:
                    await session.initialize()
                    failures: list[tuple[str, dict[str, Any], str]] = [
                        ("list_scenarios", {"extra": True}, "extra"),
                        ("run_scripted_benchmark", {"caseId": "slot-lost"}, "caseId"),
                        (
                            "inspect_case_evidence",
                            {"case_id": "slot-lost", "build_id": "baseline", "extra": True},
                            "extra",
                        ),
                        (
                            "inspect_case_evidence",
                            {"case_id": "all", "build_id": "baseline"},
                            "Input should be",
                        ),
                        (
                            "inspect_case_evidence",
                            {"case_id": "../private/secret", "build_id": "baseline"},
                            "Input should be",
                        ),
                        (
                            "inspect_case_evidence",
                            {"case_id": "slot-lost"},
                            "build_id",
                        ),
                        (
                            "inspect_case_evidence",
                            {
                                "case_id": "slot-lost",
                                "build_id": "baseline",
                                "source": "http://127.0.0.1",
                            },
                            "Input should be",
                        ),
                        (
                            "run_scripted_benchmark",
                            {"case_id": "all", "build_id": "http://127.0.0.1"},
                            "Input should be",
                        ),
                        (
                            "run_scripted_benchmark",
                            {"case_id": ["slot-lost"]},
                            "Input should be",
                        ),
                        (
                            "read_file",
                            {"path": "C:/private/secret.txt"},
                            "Unknown tool",
                        ),
                    ]
                    for tool_name, arguments, expected_text in failures:
                        with self.subTest(tool=tool_name, arguments=arguments):
                            result = await session.call_tool(tool_name, arguments)
                            self.assertTrue(result.is_error)
                            self.assertIsNone(result.structured_content)
                            self.assertTrue(result.content)
                            text = result.content[0].text  # type: ignore[union-attr]
                            self.assertIn(expected_text, text)

                    alive = await session.call_tool("list_scenarios", {})
                    self.assertFalse(alive.is_error)
                    payload = alive.structured_content
                    assert isinstance(payload, dict)
                    self.assertEqual(payload["mode"], "list-scenarios")

        async def bounded() -> None:
            with anyio.fail_after(45):
                await scenario()

        anyio.run(bounded)


if __name__ == "__main__":
    unittest.main()
