"""Offline stdio MCP server for CallBench's synthetic scripted fixtures.

The server exposes three bounded, closed-enum tools over the official Python MCP SDK:

* ``list_scenarios`` lists the fixed cases, builds and fixture metadata.
* ``run_scripted_benchmark`` evaluates scripted attempts in memory.
* ``inspect_case_evidence`` returns findings, citations, delivered text, ledger
  revisions and trace events for one case and build.

Inputs never accept filesystem paths, URLs, credentials or free-form text. The server
writes no files, starts no listeners and makes no network, live-model or voice calls.
The default CallBench install stays standard-library only; the SDK is available through
the optional ``[mcp]`` extra and imported lazily by :func:`create_server`.
"""

from __future__ import annotations

import importlib
import sys
from collections.abc import Sequence
from typing import Any, Literal, cast

from . import EVALUATOR_VERSION, SCHEMA_VERSION, __version__
from .evaluator import evaluate_trace
from .scenarios import (
    BUILD_IDS,
    CASE_REVISION,
    CASES,
    FIXTURE_CLOCK_START,
    FIXTURE_TIMEZONE,
    SLOTS,
    generate_traces,
)
from .trace import Trace

SERVER_NAME = "callbench"
SERVER_TITLE = "CallBench Offline MCP"
SUITE_ID = "offline-scripted"
CONVERSATION_EVIDENCE = "scripted_delivered_text"
SERVER_INSTRUCTIONS = (
    "Offline-only CallBench tools for synthetic scripted booking-agent fixtures. "
    "Use list_scenarios to discover fixed cases and builds, run_scripted_benchmark to "
    "evaluate scripted attempts in memory, and inspect_case_evidence to read findings, "
    "cited events, delivered text and ledger revisions for one case and build. Inputs "
    "are closed enums only. No arbitrary paths, URLs, credentials, network, live "
    "model/voice calls or persistent runs are accepted. Results are scripted delivered "
    "text, not voice evidence."
)

CASE_IDS: tuple[str, ...] = tuple(CASES)
CASE_FILTERS: tuple[str, ...] = ("all", *CASE_IDS)
BUILD_FILTERS: tuple[str, ...] = ("all", *BUILD_IDS)
SOURCE_FILTERS: tuple[str, ...] = ("all", "conversation", "transport", "calendar")

CaseId = Literal["slot-lost", "lost-response"]
BuildId = Literal["baseline", "candidate"]
CaseFilter = Literal["all", "slot-lost", "lost-response"]
BuildFilter = Literal["all", "baseline", "candidate"]
SourceFilter = Literal["all", "conversation", "transport", "calendar"]


class MCPDependencyError(RuntimeError):
    """Raised when the optional official MCP SDK is unavailable or incompatible."""


def _envelope(mode: str) -> dict[str, Any]:
    return {
        "tool": "callbench",
        "version": __version__,
        "schema_version": SCHEMA_VERSION,
        "evaluator_version": EVALUATOR_VERSION,
        "suite_id": SUITE_ID,
        "case_revision": CASE_REVISION,
        "mode": mode,
        "synthetic": True,
        "offline_only": True,
        "voice_evidence": False,
        "conversation_evidence": CONVERSATION_EVIDENCE,
        "network_access": False,
        "live_calls": False,
    }


def _validate_choice(name: str, value: object, choices: tuple[str, ...]) -> str:
    if not isinstance(value, str) or value not in choices:
        allowed = ", ".join(choices)
        raise ValueError(f"{name} must be one of: {allowed}")
    return value


def list_scenarios() -> dict[str, Any]:
    """Return the fixed offline scenarios, builds, fixture metadata and allowed inputs."""

    document = _envelope("list-scenarios")
    document.update(
        {
            "cases": [
                {
                    "case_id": case.case_id,
                    "title": case.title,
                    "fault_mode": case.fault_mode,
                    "initial_slot_id": case.initial_slot_id,
                    "requested_slot_id": case.requested_slot_id,
                    "fallback_slot_ids": list(case.fallback_slot_ids),
                }
                for case in CASES.values()
            ],
            "builds": list(BUILD_IDS),
            "fixture": {
                "case_revision": CASE_REVISION,
                "clock_start": FIXTURE_CLOCK_START,
                "timezone": FIXTURE_TIMEZONE,
                "synthetic": True,
                "slots": [
                    {
                        "slot_id": slot.slot_id,
                        "label": slot.label,
                        "start_utc": slot.start_utc,
                        "end_utc": slot.end_utc,
                    }
                    for slot in SLOTS.values()
                ],
            },
            "allowed_inputs": {
                "case_id": list(CASE_FILTERS),
                "build_id": list(BUILD_FILTERS),
                "source": list(SOURCE_FILTERS),
            },
            "limits": {
                "network_access": False,
                "live_model_calls": False,
                "live_voice_calls": False,
                "filesystem_access": False,
                "arbitrary_paths": False,
                "arbitrary_urls": False,
                "credentials": False,
                "persistent_runs": False,
                "max_cases": len(CASE_IDS),
                "max_builds": len(BUILD_IDS),
                "max_attempts_per_call": len(CASE_IDS) * len(BUILD_IDS),
            },
        }
    )
    return document


def run_scripted_benchmark(case_id: str = "all", build_id: str = "all") -> dict[str, Any]:
    """Evaluate the fixed scripted attempts in memory, optionally filtered by enum values."""

    selected_case = _validate_choice("case_id", case_id, CASE_FILTERS)
    selected_build = _validate_choice("build_id", build_id, BUILD_FILTERS)
    case_ids = [candidate for candidate in CASE_IDS if selected_case in ("all", candidate)]
    build_ids = [candidate for candidate in BUILD_IDS if selected_build in ("all", candidate)]

    attempts: list[dict[str, Any]] = []
    for trace in generate_traces():
        if trace.manifest.case_id not in case_ids or trace.manifest.build_id not in build_ids:
            continue
        evaluation = evaluate_trace(trace.to_dict())
        attempts.append(
            {
                "attempt_id": evaluation.attempt_id,
                "case_id": evaluation.case_id,
                "build_id": evaluation.build_id,
                "verdict": evaluation.verdict,
                "rule_ids": [finding.rule_id for finding in evaluation.findings],
                "findings": [finding.to_dict() for finding in evaluation.findings],
            }
        )

    build_summary: dict[str, dict[str, int]] = {}
    for selected in build_ids:
        counts = {"total": 0, "Pass": 0, "Fail": 0, "Review": 0, "Error": 0}
        for attempt in attempts:
            if attempt["build_id"] == selected:
                counts["total"] += 1
                verdict = str(attempt["verdict"])
                if verdict in counts:
                    counts[verdict] += 1
        build_summary[selected] = counts

    by_key = {(attempt["case_id"], attempt["build_id"]): attempt for attempt in attempts}
    comparison: list[dict[str, Any]] = []
    for candidate_case in case_ids:
        baseline = by_key.get((candidate_case, "baseline"))
        candidate = by_key.get((candidate_case, "candidate"))
        comparison.append(
            {
                "case_id": candidate_case,
                "baseline_verdict": baseline["verdict"] if baseline is not None else None,
                "baseline_rule_ids": baseline["rule_ids"] if baseline is not None else [],
                "candidate_verdict": candidate["verdict"] if candidate is not None else None,
                "candidate_rule_ids": candidate["rule_ids"] if candidate is not None else [],
            }
        )

    document = _envelope("scripted-benchmark")
    document.update(
        {
            "filters": {"case_id": selected_case, "build_id": selected_build},
            "attempts": attempts,
            "comparison": comparison,
            "build_summary": build_summary,
            "evidence_note": (
                "Synthetic scripted delivered text only; not voice evidence and not a live run."
            ),
        }
    )
    return document


def _trace_for(case_id: str, build_id: str) -> Trace:
    for trace in generate_traces():
        if trace.manifest.case_id == case_id and trace.manifest.build_id == build_id:
            return trace
    raise RuntimeError(f"no scripted trace for {case_id!r}/{build_id!r}")  # pragma: no cover


def inspect_case_evidence(case_id: str, build_id: str, source: str = "all") -> dict[str, Any]:
    """Return one scripted attempt's findings and evidence using existing in-memory engine."""

    selected_case = _validate_choice("case_id", case_id, CASE_IDS)
    selected_build = _validate_choice("build_id", build_id, BUILD_IDS)
    selected_source = _validate_choice("source", source, SOURCE_FILTERS)

    trace = _trace_for(selected_case, selected_build)
    evaluation = evaluate_trace(trace.to_dict())
    all_events = [event.to_dict() for event in trace.events]
    filtered_events = [
        event
        for event in all_events
        if selected_source == "all" or event["source"] == selected_source
    ]

    assistant_delivered_text: list[dict[str, Any]] = []
    calendar_revisions: list[dict[str, Any]] = []
    for event in all_events:
        raw_payload = event.get("payload")
        if not isinstance(raw_payload, dict):
            continue
        payload = cast(dict[str, Any], raw_payload)
        event_type = event.get("type")
        if (
            event_type == "conversation.assistant_delivered"
            and event.get("source") == "conversation"
        ):
            assistant_delivered_text.append(
                {
                    "event_id": event["event_id"],
                    "seq": event["seq"],
                    "speaker": payload.get("speaker"),
                    "text": payload.get("text"),
                    "evidence_kind": payload.get("evidence_kind"),
                    "delivery_channel": payload.get("delivery_channel"),
                    "is_voice_evidence": payload.get("is_voice_evidence"),
                }
            )
        elif event_type == "calendar.revision_committed" and event.get("source") == "calendar":
            calendar_revisions.append(
                {
                    "event_id": event["event_id"],
                    "seq": event["seq"],
                    "booking_id": payload.get("booking_id"),
                    "intent_id": payload.get("intent_id"),
                    "request_key": payload.get("request_key"),
                    "slot_id": payload.get("slot_id"),
                    "previous_slot_id": payload.get("previous_slot_id"),
                    "previous_revision": payload.get("previous_revision"),
                    "revision": payload.get("revision"),
                    "action": payload.get("action"),
                    "actor": payload.get("actor"),
                }
            )

    findings = [finding.to_dict() for finding in evaluation.findings]
    cited_ids = {citation for finding in evaluation.findings for citation in finding.citations}
    cited_event_ids = [
        str(event["event_id"]) for event in all_events if event.get("event_id") in cited_ids
    ]

    document = _envelope("inspect-case-evidence")
    document.update(
        {
            "case_id": selected_case,
            "build_id": selected_build,
            "source_filter": selected_source,
            "attempt_id": evaluation.attempt_id,
            "manifest": trace.manifest.to_dict(),
            "verdict": evaluation.verdict,
            "findings": findings,
            "cited_event_ids": cited_event_ids,
            "assistant_delivered_text": assistant_delivered_text,
            "calendar_revisions": calendar_revisions,
            "events": filtered_events,
            "event_count": len(filtered_events),
            "total_event_count": len(all_events),
        }
    )
    return document


_LIST_SCENARIOS_IMPL = list_scenarios
_RUN_SCRIPTED_BENCHMARK_IMPL = run_scripted_benchmark
_INSPECT_CASE_EVIDENCE_IMPL = inspect_case_evidence


def _load_mcp_sdk() -> tuple[Any, Any, Any]:
    try:
        mcpserver_module = importlib.import_module("mcp.server.mcpserver")
        exceptions_module = importlib.import_module("mcp.server.mcpserver.exceptions")
        types_module = importlib.import_module("mcp.types")
    except ImportError as exc:
        raise MCPDependencyError(
            "the optional MCP SDK is not installed; install it with: pip install 'callbench[mcp]'"
        ) from exc
    server_class = getattr(mcpserver_module, "MCPServer", None)
    tool_error_class = getattr(exceptions_module, "ToolError", None)
    annotations_class = getattr(types_module, "ToolAnnotations", None)
    if server_class is None or tool_error_class is None or annotations_class is None:
        raise MCPDependencyError(
            "unsupported MCP SDK version; install the pinned extra with: "
            "pip install 'callbench[mcp]'"
        )
    return server_class, tool_error_class, annotations_class


def _annotations(annotations_class: Any, title: str) -> Any:
    return annotations_class(
        title=title,
        read_only_hint=True,
        destructive_hint=False,
        idempotent_hint=True,
        open_world_hint=False,
    )


def create_server() -> Any:
    """Create the official-SDK stdio MCP server with three bounded offline tools."""

    server_class, tool_error_class, annotations_class = _load_mcp_sdk()
    server: Any = server_class(
        name=SERVER_NAME,
        title=SERVER_TITLE,
        version=__version__,
        instructions=SERVER_INSTRUCTIONS,
    )

    def list_scenarios() -> dict[str, Any]:
        return _LIST_SCENARIOS_IMPL()

    def run_scripted_benchmark(
        case_id: CaseFilter = "all",
        build_id: BuildFilter = "all",
    ) -> dict[str, Any]:
        try:
            return _RUN_SCRIPTED_BENCHMARK_IMPL(case_id=case_id, build_id=build_id)
        except ValueError as exc:
            raise tool_error_class(str(exc)) from exc

    def inspect_case_evidence(
        case_id: CaseId,
        build_id: BuildId,
        source: SourceFilter = "all",
    ) -> dict[str, Any]:
        try:
            return _INSPECT_CASE_EVIDENCE_IMPL(case_id=case_id, build_id=build_id, source=source)
        except ValueError as exc:
            raise tool_error_class(str(exc)) from exc

    server.add_tool(
        list_scenarios,
        name="list_scenarios",
        title="List offline scenarios",
        description=(
            "List the fixed synthetic CallBench cases, builds, fixture slots and closed "
            "input enums. Takes no inputs and makes no network or live calls."
        ),
        annotations=_annotations(annotations_class, "List offline scenarios"),
    )
    server.add_tool(
        run_scripted_benchmark,
        name="run_scripted_benchmark",
        title="Run scripted benchmark",
        description=(
            "Evaluate the fixed scripted baseline and candidate builds in memory. "
            "Optional case_id and build_id filters are closed enums; results are synthetic "
            "scripted delivered text, not voice evidence."
        ),
        annotations=_annotations(annotations_class, "Run scripted benchmark"),
    )
    server.add_tool(
        inspect_case_evidence,
        name="inspect_case_evidence",
        title="Inspect case evidence",
        description=(
            "Inspect one scripted case and build: verdict, findings with citations, "
            "delivered text, calendar revisions and trace events. Optional source filters "
            "the returned events to one evidence source; all inputs are closed enums."
        ),
        annotations=_annotations(annotations_class, "Inspect case evidence"),
    )

    # SDK 2.4 caches the advertised schema separately from its Pydantic parser.
    # Reject misspelled filters before the benchmark can default to all cases.
    for tool in server._tool_manager.list_tools():
        model = tool.fn_metadata.arg_model
        model.model_config["extra"] = "forbid"
        model.model_rebuild(force=True)
        tool.parameters["additionalProperties"] = False

    return server


def main(argv: Sequence[str] | None = None) -> int:
    """Run the stdio MCP server, or report usage and dependency problems on stderr."""

    args = list(sys.argv[1:] if argv is None else argv)
    if args:
        if args in (["-h"], ["--help"]):
            print("usage: python -m callbench.mcp_server")
            print(
                "Run the offline CallBench MCP server over stdio. "
                "No arguments, paths or environment variables are required."
            )
            return 0
        print("callbench.mcp_server: error: no arguments are supported", file=sys.stderr)
        return 2
    try:
        server = create_server()
    except MCPDependencyError as exc:
        print(f"callbench.mcp_server: error: {exc}", file=sys.stderr)
        return 2
    try:
        server.run("stdio")
    except KeyboardInterrupt:
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
