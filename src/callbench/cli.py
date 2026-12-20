"""Command-line interface for ``callbench run`` and ``callbench replay``."""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, cast

from . import EVALUATOR_VERSION, SCHEMA_VERSION, __version__
from .evaluator import Evaluation, evaluate_trace, execution_error_evaluation
from .report import ReportAttempt, render_report
from .scenarios import (
    BUILD_IDS,
    CASE_REVISION,
    CASES,
    FIXTURE_CLOCK_START,
    FIXTURE_TIMEZONE,
    generate_traces,
)
from .trace import (
    TraceFormatError,
    read_trace_json,
    safe_slug,
    write_json,
)


def _as_mapping(value: Any) -> Mapping[str, Any] | None:
    if isinstance(value, Mapping):
        return cast(Mapping[str, Any], value)
    return None


def _resolve_source_sha(explicit: str | None, input_dir: Path | None) -> str | None:
    if explicit is not None and explicit.strip():
        return explicit.strip()
    for variable in ("CALLBENCH_SOURCE_SHA", "GITHUB_SHA"):
        value = os.environ.get(variable)
        if value is not None and value.strip():
            return value.strip()
    if input_dir is not None:
        run_path = input_dir / "run.json"
        try:
            raw = json.loads(run_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return None
        run_data = _as_mapping(raw)
        if run_data is not None:
            inherited = run_data.get("source_sha")
            if isinstance(inherited, str) and inherited.strip():
                return inherited.strip()
    return None


def _attempt_summary(evaluation: Evaluation) -> dict[str, Any]:
    return {
        "attempt_id": evaluation.attempt_id,
        "case_id": evaluation.case_id,
        "build_id": evaluation.build_id,
        "verdict": evaluation.verdict,
        "rule_ids": [finding.rule_id for finding in evaluation.findings],
        "findings": [finding.to_dict() for finding in evaluation.findings],
    }


def _build_run_info(
    mode: str, source_sha: str | None, records: Sequence[ReportAttempt]
) -> dict[str, Any]:
    summaries = [_attempt_summary(record.evaluation) for record in records]
    by_key = {(summary["case_id"], summary["build_id"]): summary for summary in summaries}
    comparison: list[dict[str, Any]] = []
    case_ids = list(CASES)
    for summary in summaries:
        if summary["case_id"] not in case_ids:
            case_ids.append(str(summary["case_id"]))
    for case_id in case_ids:
        baseline = by_key.get((case_id, "baseline"))
        candidate = by_key.get((case_id, "candidate"))
        comparison.append(
            {
                "case_id": case_id,
                "baseline_verdict": baseline["verdict"] if baseline is not None else None,
                "baseline_rule_ids": baseline["rule_ids"] if baseline is not None else [],
                "candidate_verdict": candidate["verdict"] if candidate is not None else None,
                "candidate_rule_ids": candidate["rule_ids"] if candidate is not None else [],
            }
        )

    build_summary: dict[str, dict[str, int]] = {}
    for build_id in BUILD_IDS:
        counts = {"total": 0, "Pass": 0, "Fail": 0, "Review": 0, "Error": 0}
        for summary in summaries:
            if summary["build_id"] == build_id:
                counts["total"] += 1
                verdict = str(summary["verdict"])
                if verdict in counts:
                    counts[verdict] += 1
        build_summary[build_id] = counts

    return {
        "tool": "callbench",
        "version": __version__,
        "schema_version": SCHEMA_VERSION,
        "evaluator_version": EVALUATOR_VERSION,
        "synthetic": True,
        "mode": mode,
        "source_sha": source_sha,
        "fixture": {
            "case_revision": CASE_REVISION,
            "clock_start": FIXTURE_CLOCK_START,
            "timezone": FIXTURE_TIMEZONE,
            "synthetic": True,
            "conversation_evidence": "scripted_delivered_text",
            "voice_evidence": False,
        },
        "attempts": summaries,
        "comparison": comparison,
        "build_summary": build_summary,
    }


def _write_findings(output_dir: Path, filename_stem: str, evaluation: Evaluation) -> None:
    write_json(output_dir / "findings" / f"{safe_slug(filename_stem)}.json", evaluation.to_dict())


def _write_report(
    output_dir: Path, records: Sequence[ReportAttempt], run_info: Mapping[str, Any]
) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    write_json(output_dir / "run.json", run_info)
    (output_dir / "report.html").write_text(render_report(records, run_info), encoding="utf-8")


def _print_summary(records: Sequence[ReportAttempt], output_dir: Path) -> None:
    print("CallBench Milestone 1 - synthetic fixtures - scripted delivered text only")
    for record in records:
        evaluation = record.evaluation
        rules = ", ".join(finding.rule_id for finding in evaluation.findings) or "no findings"
        print(f"  {evaluation.case_id} / {evaluation.build_id}: {evaluation.verdict} ({rules})")
    print(f"Artifacts written to {output_dir}")


def _command_run(args: argparse.Namespace) -> int:
    output_dir = Path(args.output)
    output_dir.mkdir(parents=True, exist_ok=True)
    records: list[ReportAttempt] = []
    for trace in generate_traces():
        trace_dict = trace.to_dict()
        write_json(
            output_dir / "traces" / f"{safe_slug(trace.manifest.attempt_id)}.json",
            trace_dict,
        )
        evaluation = evaluate_trace(trace_dict)
        _write_findings(output_dir, trace.manifest.attempt_id, evaluation)
        records.append(ReportAttempt(trace=trace_dict, evaluation=evaluation))
    source_sha = _resolve_source_sha(args.source_sha, None)
    run_info = _build_run_info("run", source_sha, records)
    _write_report(output_dir, records, run_info)
    _print_summary(records, output_dir)
    return 0


def _command_replay(args: argparse.Namespace) -> int:
    input_dir = Path(args.input_dir)
    traces_dir = input_dir / "traces"
    if not traces_dir.is_dir():
        print(
            f"callbench: error: input directory has no traces/ folder: {input_dir}",
            file=sys.stderr,
        )
        return 2
    trace_paths = sorted(path for path in traces_dir.glob("*.json") if path.is_file())
    if not trace_paths:
        print(f"callbench: error: no trace JSON files found in {traces_dir}", file=sys.stderr)
        return 2

    output_dir = Path(args.output)
    output_dir.mkdir(parents=True, exist_ok=True)
    records: list[ReportAttempt] = []
    for path in trace_paths:
        try:
            raw = read_trace_json(path)
        except TraceFormatError as exc:
            evaluation = execution_error_evaluation(path.stem, str(exc))
            trace_mapping: Mapping[str, Any] = {
                "manifest": {
                    "attempt_id": path.stem,
                    "case_id": "unknown",
                    "build_id": "unknown",
                    "synthetic": True,
                },
                "events": [],
            }
        else:
            raw_mapping = _as_mapping(raw)
            trace_mapping = raw_mapping if raw_mapping is not None else {}
            evaluation = evaluate_trace(raw, fallback_attempt_id=path.stem)
        _write_findings(output_dir, path.stem, evaluation)
        records.append(ReportAttempt(trace=trace_mapping, evaluation=evaluation))

    source_sha = _resolve_source_sha(args.source_sha, input_dir)
    run_info = _build_run_info("replay", source_sha, records)
    _write_report(output_dir, records, run_info)
    _print_summary(records, output_dir)
    return 0


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="callbench",
        description=(
            "Offline evidence runner for CallBench Milestone 1 synthetic booking fixtures."
        ),
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    subparsers = parser.add_subparsers(dest="command", required=True)

    run_parser = subparsers.add_parser(
        "run", help="Run both cases against both scripted builds and write artifacts."
    )
    run_parser.add_argument("--output", required=True, type=Path, help="Artifact directory.")
    run_parser.add_argument(
        "--source-sha",
        default=None,
        help="Optional source commit SHA to record (defaults to CALLBENCH_SOURCE_SHA/GITHUB_SHA).",
    )

    replay_parser = subparsers.add_parser(
        "replay", help="Re-derive findings and report from saved trace JSON files."
    )
    replay_parser.add_argument(
        "--input", required=True, dest="input_dir", type=Path, help="Directory from a run."
    )
    replay_parser.add_argument(
        "--output", required=True, type=Path, help="Directory for replayed artifacts."
    )
    replay_parser.add_argument(
        "--source-sha",
        default=None,
        help="Optional source commit SHA to record (defaults to input run.json or environment).",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    command = str(args.command)
    try:
        if command == "run":
            return _command_run(args)
        if command == "replay":
            return _command_replay(args)
    except OSError as exc:
        print(f"callbench: error: {exc}", file=sys.stderr)
        return 2
    print(f"callbench: error: unknown command {command!r}", file=sys.stderr)
    return 2
