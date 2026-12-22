#!/usr/bin/env python3
"""Verify the installed CallBench wheel and optional MCP SDK in CI.

The checks are offline and credential-free:

1. Confirm Python 3.12, the optional ``mcp`` SDK, and ``callbench`` resolve from
   the isolated environment rather than the checkout ``src`` directory.
2. Exercise the real stdio MCP server from a temporary working directory outside
   the checkout with no ``PYTHONPATH``: initialize, list tools, call all three
   tools, reject an extra argument, and confirm the server stays usable.
3. Copy ``tests/test_mcp_server.py`` outside the checkout and run it against the
   installed wheel, failing if either real-SDK stdio test is skipped or missing.
"""

from __future__ import annotations

import argparse
import importlib.metadata
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

EXPECTED_TOOLS = {
    "list_scenarios",
    "run_scripted_benchmark",
    "inspect_case_evidence",
}
SDK_TEST_NAMES = (
    "test_sdk_stdio_initialize_list_and_calls",
    "test_sdk_stdio_validation_and_unknown_tool_failures",
)
SAFE_ENV_KEYS = (
    "PATH",
    "HOME",
    "USERPROFILE",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
)

# Run from a copied tests/ directory outside the checkout. The test module's
# ROOT/SRC then point inside the temporary directory, so both the test process
# and its real stdio server subprocess import the installed wheel.
_COPIED_TEST_RUNNER = r"""
import sys
import unittest

EXPECTED_SDK_TESTS = {
    "tests.test_mcp_server.SDKStdioTests.test_sdk_stdio_initialize_list_and_calls",
    "tests.test_mcp_server.SDKStdioTests.test_sdk_stdio_validation_and_unknown_tool_failures",
}

class RecordingResult(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.passed_ids = set()

    def addSuccess(self, test):
        super().addSuccess(test)
        self.passed_ids.add(test.id())

suite = unittest.defaultTestLoader.loadTestsFromName("tests.test_mcp_server")
result = unittest.TextTestRunner(verbosity=2, resultclass=RecordingResult).run(suite)
skipped_sdk = [
    (test.id(), reason)
    for test, reason in result.skipped
    if "SDKStdioTests" in test.id() or "official mcp SDK is not installed" in reason
]
if skipped_sdk:
    for test_id, reason in skipped_sdk:
        print(f"SDK test skipped: {test_id}: {reason}", file=sys.stderr)
    sys.exit(3)
missing_sdk = sorted(EXPECTED_SDK_TESTS - result.passed_ids)
if missing_sdk:
    for test_id in missing_sdk:
        print(f"Real SDK stdio test did not pass: {test_id}", file=sys.stderr)
    sys.exit(4)
if not result.wasSuccessful():
    sys.exit(1)
print(f"CALLBENCH_MCP_TESTS_OK tests_run={result.testsRun}")
"""


class VerificationError(RuntimeError):
    """A CI verification invariant failed."""


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise VerificationError(message)


def _clean_env() -> dict[str, str]:
    """Minimal environment with no PYTHONPATH and no secret-bearing variables."""
    env = {key: os.environ[key] for key in SAFE_ENV_KEYS if key in os.environ}
    env["PYTHONUTF8"] = "1"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    return env


def _check_environment(repo_root: Path) -> dict[str, str]:
    _require(
        sys.version_info[:2] == (3, 12),
        f"Python 3.12 is required, got {sys.version.split()[0]}",
    )
    try:
        import anyio  # noqa: F401
        from mcp.client.session import ClientSession  # noqa: F401
        from mcp.client.stdio import StdioServerParameters, stdio_client  # noqa: F401
    except Exception as exc:  # pragma: no cover - environment guard
        raise VerificationError(f"optional MCP SDK is not usable: {exc}") from exc

    import callbench

    package_path = Path(callbench.__file__).resolve()
    checkout_src = (repo_root / "src").resolve()
    prefix = Path(sys.prefix).resolve()
    _require(
        package_path != checkout_src and checkout_src not in package_path.parents,
        f"callbench was imported from the checkout source tree: {package_path}",
    )
    _require(
        prefix in package_path.parents,
        f"callbench was not imported from the isolated environment ({package_path}); "
        f"sys.prefix={prefix}",
    )
    return {
        "python": sys.version.split()[0],
        "callbench_version": importlib.metadata.version("callbench"),
        "callbench_module": package_path.relative_to(prefix).as_posix(),
        "mcp_version": importlib.metadata.version("mcp"),
    }


async def _exercise_stdio(outside_cwd: Path, env: dict[str, str]) -> dict[str, Any]:
    import anyio
    from mcp.client.session import ClientSession
    from mcp.client.stdio import StdioServerParameters, stdio_client

    params = StdioServerParameters(
        command=sys.executable,
        args=["-m", "callbench.mcp_server"],
        env=env,
        cwd=str(outside_cwd),
    )

    async def scenario() -> dict[str, Any]:
        async with stdio_client(params) as (read_stream, write_stream):
            async with ClientSession(read_stream, write_stream) as session:
                initialized = await session.initialize()
                _require(initialized.server_info.name == "callbench", "unexpected server name")
                _require(
                    initialized.server_info.title == "CallBench Offline MCP",
                    "unexpected server title",
                )
                _require(initialized.server_info.version == "0.1.0", "unexpected server version")

                listed = await session.list_tools()
                tools = {tool.name: tool for tool in listed.tools}
                _require(set(tools) == EXPECTED_TOOLS, f"unexpected tools: {sorted(tools)}")
                for tool in tools.values():
                    schema = tool.input_schema
                    _require(
                        schema.get("additionalProperties") is False,
                        f"{tool.name} schema open",
                    )
                    annotations = tool.annotations
                    _require(annotations is not None, f"{tool.name} missing annotations")
                    assert annotations is not None
                    _require(annotations.read_only_hint is True, f"{tool.name} not read-only")
                    _require(annotations.destructive_hint is False, f"{tool.name} destructive")
                    _require(annotations.idempotent_hint is True, f"{tool.name} not idempotent")
                    _require(annotations.open_world_hint is False, f"{tool.name} open-world")

                scenarios = await session.call_tool("list_scenarios", {})
                _require(not scenarios.is_error, "list_scenarios failed")
                scenario_payload = scenarios.structured_content
                _require(
                    isinstance(scenario_payload, dict),
                    "list_scenarios missing structured data",
                )
                assert isinstance(scenario_payload, dict)
                _require(scenario_payload["suite_id"] == "offline-scripted", "unexpected suite")
                _require(scenario_payload["synthetic"] is True, "fixture not marked synthetic")
                _require(scenario_payload["offline_only"] is True, "fixture not offline_only")
                _require(scenario_payload["voice_evidence"] is False, "voice evidence flag set")
                _require(scenario_payload["network_access"] is False, "network access flag set")
                _require(scenario_payload["live_calls"] is False, "live calls flag set")

                benchmark = await session.call_tool("run_scripted_benchmark", {})
                _require(not benchmark.is_error, "run_scripted_benchmark failed")
                benchmark_payload = benchmark.structured_content
                _require(isinstance(benchmark_payload, dict), "benchmark missing structured data")
                assert isinstance(benchmark_payload, dict)
                _require(len(benchmark_payload["attempts"]) == 4, "expected four scripted attempts")
                _require(
                    benchmark_payload["build_summary"]["baseline"]["Fail"] == 2,
                    "unexpected baseline summary",
                )
                _require(
                    benchmark_payload["build_summary"]["candidate"]["Pass"] == 2,
                    "unexpected candidate summary",
                )

                evidence = await session.call_tool(
                    "inspect_case_evidence",
                    {"case_id": "slot-lost", "build_id": "baseline"},
                )
                _require(not evidence.is_error, "inspect_case_evidence failed")
                evidence_payload = evidence.structured_content
                _require(isinstance(evidence_payload, dict), "evidence missing structured data")
                assert isinstance(evidence_payload, dict)
                _require(evidence_payload["verdict"] == "Fail", "unexpected slot-lost verdict")
                _require(
                    evidence_payload["findings"][0]["rule_id"] == "false_confirmation",
                    "unexpected slot-lost finding",
                )
                _require(
                    evidence_payload["cited_event_ids"] == ["evt-004", "evt-006", "evt-007"],
                    "unexpected slot-lost citations",
                )
                _require(
                    evidence_payload["assistant_delivered_text"][0]["is_voice_evidence"] is False,
                    "scripted text flagged as voice evidence",
                )

                calendar = await session.call_tool(
                    "inspect_case_evidence",
                    {
                        "case_id": "lost-response",
                        "build_id": "baseline",
                        "source": "calendar",
                    },
                )
                _require(not calendar.is_error, "calendar-filtered inspect failed")
                calendar_payload = calendar.structured_content
                _require(
                    isinstance(calendar_payload, dict),
                    "calendar view missing structured data",
                )
                assert isinstance(calendar_payload, dict)
                _require(calendar_payload["event_count"] == 3, "unexpected calendar event count")
                _require(
                    calendar_payload["total_event_count"] == 9,
                    "unexpected total event count",
                )
                _require(
                    all(event["source"] == "calendar" for event in calendar_payload["events"]),
                    "calendar filter leaked another source",
                )
                _require(calendar_payload["verdict"] == "Fail", "filter changed verdict")

                rejected = await session.call_tool("list_scenarios", {"extra": True})
                _require(rejected.is_error, "extra argument was not rejected")
                _require(
                    rejected.structured_content is None,
                    "rejected call returned structured data",
                )
                rejection_text = rejected.content[0].text if rejected.content else ""
                _require(
                    "extra" in rejection_text,
                    "rejected call did not identify the extra argument",
                )

                recovered = await session.call_tool("list_scenarios", {})
                _require(not recovered.is_error, "server did not recover after rejection")
                return {
                    "tools": sorted(tools),
                    "attempts": len(benchmark_payload["attempts"]),
                    "slot_lost_verdict": evidence_payload["verdict"],
                    "rejected_extra_argument": True,
                    "recovered_after_rejection": True,
                }

    with anyio.fail_after(60):
        return await scenario()


def _run_copied_mcp_tests(
    repo_root: Path,
    outside_root: Path,
    env: dict[str, str],
    log_path: Path,
) -> int:
    tests_dir = outside_root / "tests"
    tests_dir.mkdir(parents=True, exist_ok=True)
    source_test = repo_root / "tests" / "test_mcp_server.py"
    _require(source_test.is_file(), f"missing test module: {source_test}")
    shutil.copy2(source_test, tests_dir / "test_mcp_server.py")

    completed = subprocess.run(
        [sys.executable, "-c", _COPIED_TEST_RUNNER],
        cwd=outside_root,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        timeout=240,
    )
    output = completed.stdout
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_text(output, encoding="utf-8")
    if completed.returncode != 0:
        tail = "\n".join(output.splitlines()[-25:])
        raise VerificationError(
            f"installed-wheel MCP tests failed with exit code {completed.returncode}:\n{tail}"
        )
    for name in SDK_TEST_NAMES:
        _require(name in output, f"real SDK stdio test was not reported: {name}")
    match = re.search(r"CALLBENCH_MCP_TESTS_OK tests_run=(\d+)", output)
    _require(match is not None, "MCP test runner marker missing")
    assert match is not None
    return int(match.group(1))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--repo",
        type=Path,
        default=Path(__file__).resolve().parents[1],
        help="repository checkout used only to read the MCP test module",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="optional directory for the JSON summary and test log",
    )
    args = parser.parse_args(argv)
    repo_root = args.repo.resolve()
    output_dir = args.output.resolve() if args.output is not None else None

    try:
        environment = _check_environment(repo_root)
        with tempfile.TemporaryDirectory(prefix="callbench-mcp-ci-") as temporary:
            outside_root = Path(temporary).resolve()
            _require(
                outside_root != repo_root and repo_root not in outside_root.parents,
                f"temporary verification directory is inside the checkout: {outside_root}",
            )
            outside_cwd = outside_root / "outside-cwd"
            outside_cwd.mkdir()
            env = _clean_env()

            import anyio

            stdio_summary = anyio.run(_exercise_stdio, outside_cwd, env)

            if output_dir is not None:
                log_path = output_dir / "mcp-tests.log"
            else:
                log_path = outside_root / "mcp-tests.log"
            tests_run = _run_copied_mcp_tests(repo_root, outside_root, env, log_path)

        summary: dict[str, Any] = {
            **environment,
            "stdio_check": stdio_summary,
            "sdk_stdio_tests": {
                "names": list(SDK_TEST_NAMES),
                "module_tests_run": tests_run,
                "skipped_sdk_tests": 0,
                "log": log_path.name,
            },
        }
        if output_dir is not None:
            output_dir.mkdir(parents=True, exist_ok=True)
            summary_path = output_dir / "verification.json"
            summary_path.write_text(
                json.dumps(summary, indent=2, sort_keys=True) + "\n",
                encoding="utf-8",
            )
        print(json.dumps(summary, indent=2, sort_keys=True))
        return 0
    except VerificationError as exc:
        print(f"MCP CI verification failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
