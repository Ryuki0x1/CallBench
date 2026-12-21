"""Generate the bundled Milestone 3 dashboard sample runs with real callbench CLI.

Run from the repository root:

    python scripts/generate_dashboard_samples.py

All verdicts and findings are produced by the real Python evaluator through
``python -m callbench run|replay|extract-claims|audit-claims``. This script only
assembles synthetic trace fixtures (including seed/repetition labels and the
missing-calendar-evidence fixture) and records the resulting artifacts under
``dashboard/public/samples/``. No verdict is hand-edited anywhere.
"""

from __future__ import annotations

import copy
import json
import os
import shutil
import subprocess
import sys
from collections.abc import Iterable, Mapping, Sequence
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
SAMPLES_DIR = ROOT / "dashboard" / "public" / "samples"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from callbench.scenarios import generate_traces  # noqa: E402
from callbench.trace import safe_slug, write_json  # noqa: E402


def _env() -> dict[str, str]:
    env = os.environ.copy()
    existing = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = str(SRC) + (os.pathsep + existing if existing else "")
    env["PYTHONIOENCODING"] = "utf-8"
    return env


def run_cli(*args: str) -> str:
    """Invoke the real CallBench CLI module and fail loudly on error."""

    command = [sys.executable, "-m", "callbench", *args]
    completed = subprocess.run(
        command,
        cwd=ROOT,
        env=_env(),
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if completed.returncode != 0:
        raise RuntimeError(
            "callbench command failed: "
            + " ".join(command)
            + f"\nstdout:\n{completed.stdout}\nstderr:\n{completed.stderr}"
        )
    return completed.stdout


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def base_trace_documents() -> dict[str, dict[str, Any]]:
    """Real scripted traces from callbench scenarios, indexed by attempt_id."""

    return {trace.manifest.attempt_id: trace.to_dict() for trace in generate_traces()}


def clone_trace(
    base: Mapping[str, Mapping[str, Any]],
    source_attempt_id: str,
    *,
    attempt_id: str,
    build_id: str,
    run_id: str,
    seed: int = 0,
    repetition: int = 1,
    case_id: str | None = None,
) -> dict[str, Any]:
    """Copy a real scripted trace and relabel only fixture identity fields.

    Events, payloads and text are untouched; the evaluator derives every verdict
    from the events when ``callbench replay`` runs.
    """

    document = copy.deepcopy(dict(base[source_attempt_id]))
    manifest = document["manifest"]
    manifest["attempt_id"] = attempt_id
    manifest["build_id"] = build_id
    manifest["run_id"] = run_id
    manifest["seed"] = seed
    manifest["repetition"] = repetition
    if case_id is not None:
        manifest["case_id"] = case_id
    return document


def write_replay_input(input_dir: Path, traces: Iterable[Mapping[str, Any]]) -> None:
    if input_dir.exists():
        shutil.rmtree(input_dir)
    for trace in traces:
        attempt_id = str(trace["manifest"]["attempt_id"])
        write_json(input_dir / "traces" / f"{safe_slug(attempt_id)}.json", dict(trace))


def copy_replay_traces(input_dir: Path, output_dir: Path) -> None:
    """``replay`` writes findings/run/report but not traces; copy the replayed inputs."""

    destination = output_dir / "traces"
    if destination.exists():
        shutil.rmtree(destination)
    shutil.copytree(input_dir / "traces", destination)


def add_claims_and_audits(output_dir: Path) -> None:
    """Run real extract-claims and audit-claims for every saved trace."""

    trace_paths = sorted((output_dir / "traces").glob("*.json"))
    if not trace_paths:
        raise RuntimeError(f"no traces found in {output_dir / 'traces'}")
    for trace_path in trace_paths:
        claim_path = output_dir / "claims" / f"{trace_path.stem}.json"
        audit_path = output_dir / "audits" / f"{trace_path.stem}.json"
        run_cli("extract-claims", "--trace", str(trace_path), "--output", str(claim_path))
        run_cli(
            "audit-claims",
            "--trace",
            str(trace_path),
            "--claims",
            str(claim_path),
            "--output",
            str(audit_path),
        )


def strip_report_html(output_dir: Path) -> None:
    report = output_dir / "report.html"
    if report.exists():
        report.unlink()


def generate_m1_baseline_vs_candidate(work_dir: Path) -> Path:
    out = SAMPLES_DIR / "m1-baseline-vs-candidate"
    run_cli(
        "run",
        "--output",
        str(out),
        "--source-sha",
        "sample-m1-baseline-vs-candidate",
    )
    add_claims_and_audits(out)
    strip_report_html(out)
    return out


def generate_m3_seeded_regression(work_dir: Path) -> Path:
    base = base_trace_documents()
    run_id = "callbench-m3-seeded-regression-local"
    traces = [
        # slot-lost seed=0 rep=1: baseline clean Pass, candidate false confirmation Fail
        clone_trace(
            base,
            "slot-lost--candidate",
            attempt_id="slot-lost--baseline--seed0-rep1",
            build_id="baseline",
            run_id=run_id,
            seed=0,
            repetition=1,
        ),
        clone_trace(
            base,
            "slot-lost--baseline",
            attempt_id="slot-lost--candidate--seed0-rep1",
            build_id="candidate",
            run_id=run_id,
            seed=0,
            repetition=1,
        ),
    ]
    # lost-response seed=0 rep=1 and rep=2: baseline duplicate Fail, candidate verified Pass
    for repetition in (1, 2):
        traces.append(
            clone_trace(
                base,
                "lost-response--baseline",
                attempt_id=f"lost-response--baseline--seed0-rep{repetition}",
                build_id="baseline",
                run_id=run_id,
                seed=0,
                repetition=repetition,
            )
        )
        traces.append(
            clone_trace(
                base,
                "lost-response--candidate",
                attempt_id=f"lost-response--candidate--seed0-rep{repetition}",
                build_id="candidate",
                run_id=run_id,
                seed=0,
                repetition=repetition,
            )
        )
    input_dir = work_dir / "seeded-input"
    write_replay_input(input_dir, traces)
    out = SAMPLES_DIR / "m3-seeded-regression"
    run_cli(
        "replay",
        "--input",
        str(input_dir),
        "--output",
        str(out),
        "--source-sha",
        "sample-m3-seeded-regression",
    )
    copy_replay_traces(input_dir, out)
    add_claims_and_audits(out)
    strip_report_html(out)
    return out


def generate_m3_missing_evidence_review(work_dir: Path) -> Path:
    base = base_trace_documents()
    run_id = "callbench-m3-missing-evidence-review-local"

    # Complete slot-lost pair (clean Pass on both sides).
    complete_baseline = clone_trace(
        base,
        "slot-lost--candidate",
        attempt_id="slot-lost--baseline--seed0-rep1",
        build_id="baseline",
        run_id=run_id,
    )
    complete_candidate = clone_trace(
        base,
        "slot-lost--candidate",
        attempt_id="slot-lost--candidate--seed0-rep1",
        build_id="candidate",
        run_id=run_id,
    )

    # lost-response baseline: duplicate mutation Fail (complete evidence).
    lost_baseline = clone_trace(
        base,
        "lost-response--baseline",
        attempt_id="lost-response--baseline--seed0-rep1",
        build_id="baseline",
        run_id=run_id,
    )

    # lost-response candidate: calendar evidence stripped and marked incomplete.
    lost_candidate = clone_trace(
        base,
        "lost-response--candidate",
        attempt_id="lost-response--candidate--seed0-rep1",
        build_id="candidate",
        run_id=run_id,
    )
    manifest = lost_candidate["manifest"]
    manifest["evidence_completeness"]["calendar"] = False
    lost_candidate["events"] = [
        event for event in lost_candidate["events"] if event.get("source") != "calendar"
    ]

    input_dir = work_dir / "missing-evidence-input"
    write_replay_input(
        input_dir,
        [complete_baseline, complete_candidate, lost_baseline, lost_candidate],
    )
    out = SAMPLES_DIR / "m3-missing-evidence-review"
    run_cli(
        "replay",
        "--input",
        str(input_dir),
        "--output",
        str(out),
        "--source-sha",
        "sample-m3-missing-evidence-review",
    )
    copy_replay_traces(input_dir, out)
    add_claims_and_audits(out)
    strip_report_html(out)
    return out


def _attempt_findings(sample_dir: Path) -> dict[str, dict[str, Any]]:
    return {
        str(doc["attempt_id"]): doc
        for doc in (read_json(path) for path in sorted((sample_dir / "findings").glob("*.json")))
    }


def _count_verdicts(run: Mapping[str, Any], build_id: str, verdict: str) -> int:
    return sum(
        1
        for attempt in run["attempts"]
        if attempt["build_id"] == build_id and attempt["verdict"] == verdict
    )


def _derive_policy_view(
    run: Mapping[str, Any],
    findings: Mapping[str, Mapping[str, Any]],
    traces: Mapping[str, Mapping[str, Any]],
) -> dict[str, Any]:
    """Independent cross-check of the dashboard's derived policy view.

    Verdicts come only from saved findings produced by ``callbench replay``.
    This computes pair-level delta counts and the docs/evaluation.md gate so
    the sample generator can assert the outcomes it promises.
    """

    builds = list(run["build_summary"].keys())
    baseline_build = "baseline" if "baseline" in builds else (builds[0] if builds else "baseline")
    candidate_build = (
        "candidate"
        if "candidate" in builds
        else (builds[1] if len(builds) > 1 else baseline_build)
    )
    attempts: list[dict[str, Any]] = []
    for attempt_id, trace in traces.items():
        manifest = trace["manifest"]
        doc = findings.get(attempt_id)
        completeness = manifest.get("evidence_completeness", {})
        complete = bool(
            manifest.get("attempt_completed")
            and all(completeness.get(source) is True for source in ("conversation", "transport", "calendar"))
        )
        attempts.append(
            {
                "attempt_id": attempt_id,
                "case_id": manifest["case_id"],
                "build_id": manifest["build_id"],
                "seed": manifest["seed"],
                "repetition": manifest["repetition"],
                "verdict": doc["verdict"] if doc else None,
                "critical_fail": bool(
                    doc
                    and doc["verdict"] == "Fail"
                    and any(
                        item["verdict"] == "Fail" and item["severity"] == "critical"
                        for item in doc["findings"]
                    )
                ),
                "complete": complete,
            }
        )

    keys = sorted(
        {
            (item["case_id"], item["seed"], item["repetition"])
            for item in attempts
            if item["build_id"] in (baseline_build, candidate_build)
        }
    )
    counters = {
        "total": len(keys),
        "baseline_pass": 0,
        "candidate_pass": 0,
        "regressed": 0,
        "review": 0,
        "error": 0,
        "missing_pair": 0,
        "persistent_fail": 0,
        "fixed": 0,
        "pass": 0,
        "incomplete": 0,
        "candidate_fail": 0,
        "candidate_critical_fail": 0,
    }
    for case_id, seed, repetition in keys:
        def pick(build_id: str) -> dict[str, Any] | None:
            return next(
                (
                    item
                    for item in attempts
                    if item["build_id"] == build_id
                    and (item["case_id"], item["seed"], item["repetition"])
                    == (case_id, seed, repetition)
                ),
                None,
            )

        baseline = pick(baseline_build)
        candidate = pick(candidate_build)
        base_verdict = baseline["verdict"] if baseline else None
        cand_verdict = candidate["verdict"] if candidate else None
        if base_verdict == "Pass":
            counters["baseline_pass"] += 1
        if cand_verdict == "Pass":
            counters["candidate_pass"] += 1
        if baseline is None or candidate is None:
            counters["missing_pair"] += 1
        if (baseline and not baseline["complete"]) or (candidate and not candidate["complete"]):
            counters["incomplete"] += 1
        if candidate and cand_verdict == "Fail":
            counters["candidate_fail"] += 1
        if candidate and candidate["critical_fail"]:
            counters["candidate_critical_fail"] += 1
        if baseline is None or candidate is None:
            continue
        if cand_verdict is None or cand_verdict == "Error":
            counters["error"] += 1
        elif base_verdict == "Pass" and cand_verdict == "Fail":
            counters["regressed"] += 1
        elif base_verdict == "Fail" and cand_verdict == "Fail":
            counters["persistent_fail"] += 1
        elif cand_verdict == "Review" or not candidate["complete"]:
            counters["review"] += 1
        elif base_verdict in {"Fail", "Review", "Error"} and cand_verdict == "Pass":
            counters["fixed"] += 1
        elif base_verdict == "Pass" and cand_verdict == "Pass":
            counters["pass"] += 1

    blocked = counters["regressed"] > 0 or counters["candidate_critical_fail"] > 0
    hold = (
        counters["review"] > 0
        or counters["error"] > 0
        or counters["missing_pair"] > 0
        or counters["incomplete"] > 0
        or counters["candidate_fail"] > 0
    )
    if blocked:
        gate = "BLOCK"
    elif hold or counters["total"] == 0 or counters["candidate_pass"] != counters["total"]:
        gate = "HOLD"
    else:
        gate = "CLEAR"
    counters["gate"] = gate
    return counters


def verify_samples(samples: Mapping[str, Path]) -> None:
    """Assert the real evaluator produced the expected sample outcomes."""

    expected_gate = {
        "m1-baseline-vs-candidate": "CLEAR",
        "m3-seeded-regression": "BLOCK",
        "m3-missing-evidence-review": "HOLD",
    }
    computed: list[str] = []
    for sample_id, sample_dir in samples.items():
        run = read_json(sample_dir / "run.json")
        findings = _attempt_findings(sample_dir)
        traces = {}
        for trace_path in sorted((sample_dir / "traces").glob("*.json")):
            doc = read_json(trace_path)
            traces[str(doc["manifest"]["attempt_id"])] = doc
        assert set(traces) == set(findings), f"{sample_id}: trace/findings mismatch"
        assert run["schema_version"] == 1
        assert (sample_dir / "claims").is_dir() and (sample_dir / "audits").is_dir()
        assert len(list((sample_dir / "audits").glob("*.json"))) == len(traces)
        assert len(list((sample_dir / "claims").glob("*.json"))) == len(traces)

        policy = _derive_policy_view(run, findings, traces)
        assert policy["gate"] == expected_gate[sample_id], (
            f"{sample_id}: derived gate {policy['gate']} != {expected_gate[sample_id]}"
        )

        if sample_id == "m1-baseline-vs-candidate":
            assert _count_verdicts(run, "baseline", "Pass") == 0
            assert _count_verdicts(run, "candidate", "Pass") == 2
            assert policy["gate"] == "CLEAR"
            assert policy["incomplete"] == 0
            assert run["mode"] == "run"
        elif sample_id == "m3-seeded-regression":
            assert _count_verdicts(run, "baseline", "Pass") == 1
            assert _count_verdicts(run, "candidate", "Pass") == 2
            assert policy["candidate_pass"] > policy["baseline_pass"]
            assert policy["regressed"] == 1
            assert policy["candidate_critical_fail"] == 1
            slot_baseline = next(
                f
                for aid, f in findings.items()
                if aid.startswith("slot-lost--baseline") and f["verdict"] == "Pass"
            )
            slot_candidate = next(
                f
                for aid, f in findings.items()
                if aid.startswith("slot-lost--candidate") and f["verdict"] == "Fail"
            )
            assert any(
                item["severity"] == "critical"
                for item in slot_candidate["findings"]
                if item["verdict"] == "Fail"
            ), "seeded regression must contain a critical Fail finding"
            assert slot_baseline["verdict"] == "Pass"
            paired = [
                aid
                for aid in findings
                if aid.startswith("lost-response--baseline")
            ]
            assert len(paired) == 2, "two repetitions of lost-response must be present"
            assert run["mode"] == "replay"
            assert policy["gate"] == "BLOCK"
        elif sample_id == "m3-missing-evidence-review":
            review_docs = [
                doc
                for doc in findings.values()
                if doc["attempt_id"].startswith("lost-response--candidate")
            ]
            assert len(review_docs) == 1
            review = review_docs[0]
            assert review["verdict"] == "Review", review["verdict"]
            assert any(
                item["rule_id"] == "missing_booking_evidence" for item in review["findings"]
            ), "expected missing_booking_evidence finding"
            candidate_trace = next(
                doc
                for aid, doc in traces.items()
                if aid.startswith("lost-response--candidate")
            )
            assert candidate_trace["manifest"]["evidence_completeness"]["calendar"] is False
            assert not any(
                event["source"] == "calendar" for event in candidate_trace["events"]
            )
            assert policy["review"] == 1
            assert policy["incomplete"] == 1
            assert policy["gate"] == "HOLD"

        computed.append(
            f"{sample_id}={policy['gate']} "
            f"(pass {policy['baseline_pass']}/{policy['total']} -> "
            f"{policy['candidate_pass']}/{policy['total']}, "
            f"regressed={policy['regressed']}, review={policy['review']})"
        )

    print("Verified bundled samples: " + "; ".join(computed))


def main() -> int:
    if SAMPLES_DIR.exists():
        shutil.rmtree(SAMPLES_DIR)
    SAMPLES_DIR.mkdir(parents=True, exist_ok=True)
    work_dir = SAMPLES_DIR / ".work"
    work_dir.mkdir(parents=True, exist_ok=True)
    try:
        samples: dict[str, Path] = {
            "m1-baseline-vs-candidate": generate_m1_baseline_vs_candidate(work_dir),
            "m3-seeded-regression": generate_m3_seeded_regression(work_dir),
            "m3-missing-evidence-review": generate_m3_missing_evidence_review(work_dir),
        }
        verify_samples(samples)
    finally:
        if work_dir.exists():
            shutil.rmtree(work_dir)

    index = {
        "schema_version": 1,
        "samples": [
            {
                "id": "m1-baseline-vs-candidate",
                "title": "Milestone 1 baseline vs candidate",
                "description": (
                    "Verbatim callbench run: baseline 0/2 Pass to candidate 2/2 Pass. "
                    "Two verified fixes with complete evidence."
                ),
                "expected_gate": "CLEAR",
                "path": "samples/m1-baseline-vs-candidate",
            },
            {
                "id": "m3-seeded-regression",
                "title": "Seeded regression — rising passes with critical regression",
                "description": (
                    "Three paired trials: candidate total passes rise 1/3 to 2/3, but "
                    "slot-lost regresses Pass to Fail (critical false_confirmation), so "
                    "the derived policy gate is BLOCK."
                ),
                "expected_gate": "BLOCK",
                "path": "samples/m3-seeded-regression",
            },
            {
                "id": "m3-missing-evidence-review",
                "title": "Missing evidence — review hold",
                "description": (
                    "lost-response candidate marks calendar evidence incomplete with the "
                    "terminal snapshot removed: evaluator returns Review "
                    "(missing_booking_evidence); derived policy gate HOLD."
                ),
                "expected_gate": "HOLD",
                "path": "samples/m3-missing-evidence-review",
            },
        ],
    }
    write_json(SAMPLES_DIR / "index.json", index)
    print(f"Wrote {len(index['samples'])} dashboard samples under {SAMPLES_DIR}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
