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
from .claim_extractor import calibrate_extractor, extract_claims_for_trace
from .claims import ClaimRecordFormatError, audit_claims, parse_claim_record, read_claim_record
from .evaluator import Evaluation, evaluate_trace, execution_error_evaluation
from .live_runner import DEFAULT_PROMPT_VERSION, run_live_suite
from .providers import (
    PROVIDER_PRESETS,
    effective_api_key_env,
    list_provider_presets,
    parse_header_args,
    resolve_adapter_config,
)
from .report import ReportAttempt, render_report
from .runtime_adapter import AdapterError, OpenAICompatAdapter, redact_secret
from .scenarios import (
    BUILD_IDS,
    CASE_REVISION,
    CASES,
    FIXTURE_CLOCK_START,
    FIXTURE_TIMEZONE,
    generate_traces,
)
from .speech import VOICE_PROVIDERS, is_voice_key_env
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
    build_ids = list(BUILD_IDS)
    for summary in summaries:
        build_id = str(summary["build_id"])
        if build_id not in build_ids:
            build_ids.append(build_id)
    for build_id in build_ids:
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
            "conversation_evidence": _conversation_evidence(records),
            "voice_evidence": False,
        },
        "attempts": summaries,
        "comparison": comparison,
        "build_summary": build_summary,
    }


def _conversation_evidence(records: Sequence[ReportAttempt]) -> str:
    live_deliveries = 0
    scripted_deliveries = 0
    live_attempt = False
    for record in records:
        manifest = _as_mapping(record.trace.get("manifest"))
        if manifest is not None and manifest.get("assistant_mode") == "live_text":
            live_attempt = True
        raw_events = record.trace.get("events")
        if not isinstance(raw_events, list):
            continue
        for raw_event in raw_events:
            event = _as_mapping(raw_event)
            if event is None or event.get("type") != "conversation.assistant_delivered":
                continue
            payload = _as_mapping(event.get("payload"))
            if payload is None:
                continue
            evidence_kind = payload.get("evidence_kind")
            channel = payload.get("delivery_channel")
            if evidence_kind == "live_delivered_text" and channel == "live_text":
                live_deliveries += 1
            elif evidence_kind == "scripted_delivered_text":
                scripted_deliveries += 1
    if (live_deliveries > 0 or live_attempt) and scripted_deliveries > 0:
        return "mixed_delivered_text"
    if live_deliveries > 0:
        return "live_delivered_text"
    if scripted_deliveries > 0:
        return "scripted_delivered_text"
    if live_attempt:
        return "live_delivered_text"
    return "scripted_delivered_text"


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


def _print_live_summary(records: Sequence[ReportAttempt], output_dir: Path) -> None:
    print("CallBench Milestone 2 - synthetic fixtures - live delivered text (not voice evidence)")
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
    if _conversation_evidence(records) != "scripted_delivered_text":
        _print_live_summary(records, output_dir)
    else:
        _print_summary(records, output_dir)
    return 0


def _command_run_live(args: argparse.Namespace) -> int:
    build_id = str(args.build_id)
    prompt_version = str(args.prompt_version)
    if not build_id.strip():
        raise ValueError("build_id must be a non-empty string")
    if not prompt_version.strip():
        raise ValueError("prompt_version must be a non-empty string")
    extra_headers = parse_header_args(args.header)
    if args.no_temperature:
        temperature: float | None = None
    elif args.temperature is not None:
        temperature = float(args.temperature)
    else:
        temperature = 0.0
    config = resolve_adapter_config(
        provider_id=args.provider,
        base_url=args.base_url,
        model_id=str(args.model),
        api_key_env=args.api_key_env,
        no_api_key=bool(args.no_api_key),
        auth_header=args.auth_header,
        max_tokens_param=args.max_tokens_param,
        extra_headers=extra_headers,
        timeout_s=float(args.timeout_s),
        max_wall_clock_s=float(args.max_wall_clock_s),
        max_turns=int(args.max_turns),
        max_tool_calls=int(args.max_tool_calls),
        max_output_tokens=int(args.max_output_tokens),
        temperature=temperature,
    )
    adapter = OpenAICompatAdapter(config)
    case_arg = str(args.case)
    if case_arg == "all":
        cases: tuple[str, ...] = ("slot-lost", "lost-response")
    else:
        cases = (case_arg,)
    traces = run_live_suite(
        adapter,
        cases=cases,
        build_id=build_id,
        prompt_version=prompt_version,
    )
    output_dir = Path(args.output)
    output_dir.mkdir(parents=True, exist_ok=True)
    records: list[ReportAttempt] = []
    for trace in traces:
        trace_dict = trace.to_dict()
        attempt_id = trace.manifest.attempt_id
        slug = safe_slug(attempt_id)
        write_json(output_dir / "traces" / f"{slug}.json", trace_dict)
        evaluation = evaluate_trace(trace_dict)
        _write_findings(output_dir, attempt_id, evaluation)
        claim_document = extract_claims_for_trace(trace_dict)
        write_json(output_dir / "claims" / f"{slug}.json", claim_document)
        claim_record = parse_claim_record(claim_document)
        audit = audit_claims(trace_dict, claim_record)
        write_json(output_dir / "audits" / f"{slug}.json", audit.to_dict())
        records.append(ReportAttempt(trace=trace_dict, evaluation=evaluation))
    source_sha = _resolve_source_sha(args.source_sha, None)
    run_info = _build_run_info("run-live", source_sha, records)
    _write_report(output_dir, records, run_info)
    _print_live_summary(records, output_dir)
    return 0


def _command_extract_claims(args: argparse.Namespace) -> int:
    trace_path = Path(args.trace)
    output_path = Path(args.output)
    raw_trace = read_trace_json(trace_path)
    if not isinstance(raw_trace, Mapping):
        print(
            f"callbench: error: trace file must contain a JSON object: {trace_path.name}",
            file=sys.stderr,
        )
        return 2
    document = extract_claims_for_trace(cast(Mapping[str, Any], raw_trace))
    write_json(output_path, document)
    claims_value = document.get("claims")
    claim_count = len(claims_value) if isinstance(claims_value, list) else 0
    print(f"Extracted {claim_count} claim(s) from {trace_path.name}")
    print(f"Claims written to {output_path}")
    return 0


def _command_providers(args: argparse.Namespace) -> int:
    presets = list_provider_presets()
    if bool(getattr(args, "json", False)):
        document = {
            "schema_version": 1,
            "providers": [preset.to_dict() for preset in presets],
        }
        print(json.dumps(document, indent=2, ensure_ascii=False))
        return 0
    rows: list[tuple[str, str, str, str, str]] = []
    for preset in presets:
        rows.append(
            (
                preset.id,
                preset.kind,
                preset.base_url if preset.base_url is not None else "(requires --base-url)",
                preset.default_api_key_env if preset.default_api_key_env is not None else "(none)",
                preset.notes,
            )
        )
    headers = ("id", "kind", "base_url", "default_api_key_env", "notes")
    widths = [max(len(headers[index]), *(len(row[index]) for row in rows)) for index in range(4)]
    print("  ".join([headers[index].ljust(widths[index]) for index in range(4)] + [headers[4]]))
    print("  ".join(["-" * widths[index] for index in range(4)] + ["-" * len(headers[4])]))
    for row in rows:
        print("  ".join([row[index].ljust(widths[index]) for index in range(4)] + [row[4]]))
    return 0


def _command_calibrate_claims(args: argparse.Namespace) -> int:
    dataset_path = Path(args.dataset)
    result = calibrate_extractor(dataset_path)
    output_arg = args.output
    if output_arg is not None:
        output_path = Path(output_arg)
        write_json(output_path, result)
        print(
            "Calibration: "
            f"tp={result['tp']} fn={result['fn']} fp={result['fp']} tn={result['tn']} "
            f"precision={result['precision']} recall={result['recall']} "
            f"false_confirmation_leak_rate={result['false_confirmation_leak_rate']} "
            f"span_grounding_validity_rate={result['span_grounding_validity_rate']}"
        )
        print(f"Calibration report written to {output_path}")
    else:
        print(json.dumps(result, indent=2, sort_keys=True, ensure_ascii=False))
    return 0


def _command_serve(args: argparse.Namespace) -> int:
    from .server import create_server, normalize_approved_endpoints

    host = str(args.host)
    port = int(args.port)
    if port < 1 or port > 65_535:
        raise ValueError("--port must be between 1 and 65535")
    static_dir = args.static_dir
    approved_endpoints = list(getattr(args, "allow_endpoint", []) or [])
    normalize_approved_endpoints(approved_endpoints)
    voice_provider = getattr(args, "voice_provider", None)
    server = create_server(
        host,
        port,
        static_dir=static_dir,
        approved_endpoints=approved_endpoints,
        voice_provider=voice_provider,
    )
    print(
        f"CallBench loopback server listening on http://{host}:{port} "
        "(127.0.0.1 / localhost / ::1 only)"
    )
    sys.stdout.flush()
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


def _command_audit_claims(args: argparse.Namespace) -> int:
    trace_path = Path(args.trace)
    claims_path = Path(args.claims)
    output_path = Path(args.output)
    try:
        raw_trace = read_trace_json(trace_path)
    except TraceFormatError as exc:
        print(f"callbench: error: {exc}", file=sys.stderr)
        return 2
    if not isinstance(raw_trace, Mapping):
        print(
            f"callbench: error: trace file must contain a JSON object: {trace_path.name}",
            file=sys.stderr,
        )
        return 2
    try:
        record = read_claim_record(claims_path)
    except ClaimRecordFormatError as exc:
        print(f"callbench: error: {exc}", file=sys.stderr)
        return 2
    trace_mapping = cast(Mapping[str, Any], raw_trace)
    audit = audit_claims(trace_mapping, record)
    write_json(output_path, audit.to_dict())
    print(f"Claim audit: {audit.attempt_id} -> {audit.verdict} ({len(audit.results)} claims)")
    print(f"Audit written to {output_path}")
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

    audit_parser = subparsers.add_parser(
        "audit-claims",
        help="Audit extracted claim records against one saved trace without model calls.",
    )
    audit_parser.add_argument("--trace", required=True, type=Path, help="Saved trace JSON file.")
    audit_parser.add_argument(
        "--claims", required=True, type=Path, help="Versioned claim record JSON file."
    )
    audit_parser.add_argument("--output", required=True, type=Path, help="Audit output JSON file.")

    live_parser = subparsers.add_parser(
        "run-live",
        help="Run bounded live-text attempts against an OpenAI-compatible endpoint.",
    )
    live_parser.add_argument("--output", required=True, type=Path, help="Artifact directory.")
    live_parser.add_argument(
        "--case",
        choices=["slot-lost", "lost-response", "all"],
        default="all",
        help="Case to run (default: all).",
    )
    live_parser.add_argument(
        "--provider",
        choices=tuple(PROVIDER_PRESETS),
        default=None,
        help="Provider preset ID supplying default endpoint, auth env var, and quirks.",
    )
    live_parser.add_argument(
        "--base-url",
        default=None,
        help="OpenAI-compatible base URL (https, or loopback http); optional with --provider "
        "when the preset defines an endpoint.",
    )
    live_parser.add_argument("--model", required=True, help="Model ID sent in requests.")
    api_key_group = live_parser.add_mutually_exclusive_group()
    api_key_group.add_argument(
        "--api-key-env",
        default=None,
        help="Environment variable name holding the API key (omitted to send no auth).",
    )
    api_key_group.add_argument(
        "--no-api-key",
        action="store_true",
        default=False,
        help="Send no authentication header even when the provider preset defines a key env var.",
    )
    live_parser.add_argument(
        "--auth-header",
        choices=("bearer", "api-key", "x-api-key"),
        default=None,
        help="Secret header style (default: bearer from preset or adapter default).",
    )
    live_parser.add_argument(
        "--max-tokens-param",
        choices=("max_tokens", "max_completion_tokens"),
        default=None,
        help="JSON key used for max output tokens (default: preset default).",
    )
    live_parser.add_argument(
        "--header",
        action="append",
        default=[],
        metavar="NAME: VALUE",
        help="Repeatable extra request header in 'Name: Value' format.",
    )
    live_parser.add_argument("--build-id", default="live-candidate", help="Recorded build ID.")
    live_parser.add_argument(
        "--prompt-version", default=DEFAULT_PROMPT_VERSION, help="Recorded prompt version."
    )
    live_parser.add_argument("--max-turns", type=int, default=4, help="Maximum model turns.")
    live_parser.add_argument(
        "--max-tool-calls", type=int, default=6, help="Maximum tool invocations per attempt."
    )
    live_parser.add_argument(
        "--timeout-s", type=float, default=30.0, help="Per-request timeout in seconds."
    )
    live_parser.add_argument(
        "--max-wall-clock-s", type=float, default=90.0, help="Total attempt wall-clock budget."
    )
    live_parser.add_argument(
        "--max-output-tokens", type=int, default=512, help="Maximum output tokens per turn."
    )
    temperature_group = live_parser.add_mutually_exclusive_group()
    temperature_group.add_argument(
        "--temperature",
        type=float,
        default=None,
        help="Sampling temperature (default: 0.0).",
    )
    temperature_group.add_argument(
        "--no-temperature",
        action="store_true",
        default=False,
        help="Omit the temperature field entirely (required by some reasoning models).",
    )
    live_parser.add_argument(
        "--source-sha",
        default=None,
        help="Optional source commit SHA to record (defaults to CALLBENCH_SOURCE_SHA/GITHUB_SHA).",
    )

    providers_parser = subparsers.add_parser(
        "providers",
        help="List verified OpenAI-compatible provider presets without network access.",
    )
    providers_parser.add_argument(
        "--json",
        action="store_true",
        default=False,
        help="Emit machine-readable JSON instead of a table.",
    )

    extract_parser = subparsers.add_parser(
        "extract-claims",
        help="Extract deterministic confirmed_change claims from one saved trace.",
    )
    extract_parser.add_argument("--trace", required=True, type=Path, help="Saved trace JSON file.")
    extract_parser.add_argument(
        "--output", required=True, type=Path, help="Claims output JSON file."
    )

    calibrate_parser = subparsers.add_parser(
        "calibrate-claims",
        help="Score the deterministic claim extractor on a labeled calibration dataset.",
    )
    calibrate_parser.add_argument(
        "--dataset", required=True, type=Path, help="Labeled calibration dataset JSON file."
    )
    calibrate_parser.add_argument(
        "--output", default=None, type=Path, help="Optional calibration report JSON file."
    )

    serve_parser = subparsers.add_parser(
        "serve",
        help="Run the loopback-only HTTP bridge for interactive sessions and live suites.",
    )
    serve_parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Loopback host to bind: 127.0.0.1, localhost, or ::1 (default: 127.0.0.1).",
    )
    serve_parser.add_argument(
        "--port", type=int, default=8765, help="TCP port to bind (default: 8765)."
    )
    serve_parser.add_argument(
        "--static-dir",
        default=None,
        type=Path,
        help="Optional directory of static dashboard files served outside /api/.",
    )
    serve_parser.add_argument(
        "--allow-endpoint",
        action="append",
        default=[],
        metavar="BASE_URL=API_KEY_ENV",
        help=(
            "Repeatable startup approval for a custom credential + destination binding "
            "(for example https://gateway.example.test/v1=GATEWAY_API_KEY)."
        ),
    )
    serve_parser.add_argument(
        "--voice-provider",
        choices=VOICE_PROVIDERS,
        default=None,
        help=(
            "Optional server-side voice synthesis provider (disabled by default; "
            "'groq' consumes private server environment CALLBENCH_GROQ_VOICE_KEY at startup)."
        ),
    )
    return parser


def _resolved_cli_secret(args: argparse.Namespace) -> str | None:
    provider = getattr(args, "provider", None)
    api_key_env = getattr(args, "api_key_env", None)
    no_api_key = bool(getattr(args, "no_api_key", False))
    try:
        env_name = effective_api_key_env(
            provider,
            api_key_env,
            no_api_key=no_api_key,
        )
    except AdapterError:
        if isinstance(api_key_env, str) and api_key_env.strip():
            env_name = api_key_env
        elif isinstance(provider, str) and provider in PROVIDER_PRESETS:
            env_name = PROVIDER_PRESETS[provider].default_api_key_env
        else:
            env_name = None
    if isinstance(env_name, str) and env_name.strip() and not is_voice_key_env(env_name):
        return os.environ.get(env_name)
    return None


def main(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    command = str(args.command)
    try:
        if command == "run":
            return _command_run(args)
        if command == "replay":
            return _command_replay(args)
        if command == "audit-claims":
            return _command_audit_claims(args)
        if command == "run-live":
            return _command_run_live(args)
        if command == "providers":
            return _command_providers(args)
        if command == "extract-claims":
            return _command_extract_claims(args)
        if command == "calibrate-claims":
            return _command_calibrate_claims(args)
        if command == "serve":
            return _command_serve(args)
    except (AdapterError, ClaimRecordFormatError, TraceFormatError, ValueError, OSError) as exc:
        secret = _resolved_cli_secret(args)
        print(f"callbench: error: {redact_secret(str(exc), secret)}", file=sys.stderr)
        return 2
    print(f"callbench: error: unknown command {command!r}", file=sys.stderr)
    return 2
