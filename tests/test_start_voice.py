"""CB-306D local voice launcher tests.

All vault, terminal, subprocess, and server interactions are mocked. These tests
never read real secrets, invoke the Infisical CLI, start a server, or touch the
network.
"""

from __future__ import annotations

import contextlib
import getpass
import importlib.util
import io
import os
import subprocess
import sys
import unittest
import warnings
from pathlib import Path
from typing import Any
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
LAUNCHER_PATH = ROOT / "scripts" / "start_voice.py"
SPEC = importlib.util.spec_from_file_location("start_voice_launcher", LAUNCHER_PATH)
assert SPEC is not None and SPEC.loader is not None
launcher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(launcher)

FAKE_SECRET = "unit-test-groq-key-DO-NOT-USE"
EXPECTED_SERVER_COMMAND = [sys.executable, "-m", "callbench", "serve", "--voice-provider", "groq"]


def _capture_main(argv: list[str]) -> tuple[int, str, str]:
    with (
        contextlib.redirect_stdout(io.StringIO()) as stdout,
        contextlib.redirect_stderr(io.StringIO()) as stderr,
    ):
        code = launcher.main(argv)
    return code, stdout.getvalue(), stderr.getvalue()


class StartVoiceLauncherTests(unittest.TestCase):
    def test_callbench_module_entrypoint_exists(self) -> None:
        entrypoint = ROOT / "src" / "callbench" / "__main__.py"
        self.assertTrue(entrypoint.is_file())
        self.assertIn("from .cli import main", entrypoint.read_text(encoding="utf-8"))

    def test_stdin_is_tty_fails_closed_for_missing_or_closed_stream(self) -> None:
        with mock.patch.object(launcher.sys, "stdin", None):
            self.assertFalse(launcher._stdin_is_tty())
        closed = mock.Mock(isatty=mock.Mock(side_effect=ValueError("closed")))
        with mock.patch.object(launcher.sys, "stdin", closed):
            self.assertFalse(launcher._stdin_is_tty())

    def test_interactive_prompt_passes_secret_only_in_minimal_child_env(self) -> None:
        completed = subprocess.CompletedProcess(args=[], returncode=0)
        inherited = {
            "PATH": "/usr/bin",
            "HOME": "/home/tester",
            "LANG": "C.UTF-8",
            "OPENAI_API_KEY": "inherited-openai-key",
            "DEEPSEEK_API_KEY": "inherited-deepseek-key",
            "GROQ_API_KEY": "inherited-stale-groq-key",
            "AWS_SECRET_ACCESS_KEY": "inherited-aws-key",
            "INFISICAL_TOKEN": "inherited-infisical-token",
            "PYTHONPATH": "/tmp/untrusted-pythonpath",
        }
        with (
            mock.patch.dict(os.environ, inherited, clear=True),
            mock.patch.object(launcher, "_stdin_is_tty", return_value=True),
            mock.patch.object(
                launcher.getpass, "getpass", return_value=FAKE_SECRET
            ) as getpass_mock,
            mock.patch.object(launcher.subprocess, "run", return_value=completed) as run_mock,
            contextlib.redirect_stdout(io.StringIO()) as stdout,
            contextlib.redirect_stderr(io.StringIO()) as stderr,
        ):
            code = launcher.main([])
            self.assertEqual(os.environ.get("GROQ_API_KEY"), "inherited-stale-groq-key")
            self.assertEqual(os.environ.get("OPENAI_API_KEY"), "inherited-openai-key")

        self.assertEqual(code, 0)
        getpass_mock.assert_called_once()
        run_mock.assert_called_once()
        args, kwargs = run_mock.call_args
        self.assertEqual(args[0], EXPECTED_SERVER_COMMAND)
        self.assertEqual(kwargs["cwd"], str(ROOT))
        self.assertEqual(kwargs["env"]["CALLBENCH_GROQ_VOICE_KEY"], FAKE_SECRET)
        self.assertEqual(kwargs["env"]["PATH"], "/usr/bin")
        self.assertEqual(kwargs["env"]["HOME"], "/home/tester")
        self.assertEqual(kwargs["env"]["LANG"], "C.UTF-8")
        self.assertEqual(kwargs["env"]["PYTHONPATH"], str(ROOT / "src"))
        self.assertEqual(kwargs["env"]["PYTHONUTF8"], "1")
        self.assertEqual(
            set(kwargs["env"]),
            {
                "PATH",
                "HOME",
                "LANG",
                "PYTHONPATH",
                "PYTHONUTF8",
                launcher.VOICE_KEY_ENV,
            },
        )
        self.assertEqual(kwargs["env"]["CALLBENCH_GROQ_VOICE_KEY"], FAKE_SECRET)
        self.assertNotIn("GROQ_API_KEY", kwargs["env"])
        self.assertNotIn(FAKE_SECRET, " ".join(args[0]))
        self.assertNotIn(FAKE_SECRET, stdout.getvalue() + stderr.getvalue())

    def test_interactive_fails_closed_without_terminal_and_ignores_environment(self) -> None:
        with (
            mock.patch.dict(os.environ, {"GROQ_API_KEY": "env-key-must-not-be-used"}, clear=True),
            mock.patch.object(launcher, "_stdin_is_tty", return_value=False),
            mock.patch.object(launcher.getpass, "getpass") as getpass_mock,
            mock.patch.object(launcher.subprocess, "run") as run_mock,
            contextlib.redirect_stdout(io.StringIO()) as stdout,
            contextlib.redirect_stderr(io.StringIO()) as stderr,
        ):
            code = launcher.main([])

        self.assertEqual(code, 2)
        getpass_mock.assert_not_called()
        run_mock.assert_not_called()
        self.assertIn("terminal", stderr.getvalue())
        self.assertNotIn("env-key-must-not-be-used", stderr.getvalue() + stdout.getvalue())

    def test_interactive_fails_closed_when_getpass_falls_back(self) -> None:
        def fallback_prompt(*_args: Any, **_kwargs: Any) -> str:
            warnings.warn(
                "Can not control echo on the terminal.", getpass.GetPassWarning, stacklevel=2
            )
            return "fallback-key-must-not-be-used"

        with (
            mock.patch.object(launcher, "_stdin_is_tty", return_value=True),
            mock.patch.object(launcher.getpass, "getpass", side_effect=fallback_prompt),
            mock.patch.object(launcher.subprocess, "run") as run_mock,
            contextlib.redirect_stdout(io.StringIO()) as stdout,
            contextlib.redirect_stderr(io.StringIO()) as stderr,
        ):
            code = launcher.main([])

        self.assertEqual(code, 2)
        run_mock.assert_not_called()
        self.assertIn("hidden terminal input", stderr.getvalue())
        self.assertNotIn("fallback-key-must-not-be-used", stderr.getvalue() + stdout.getvalue())

    def test_interactive_rejects_empty_and_unreadable_secret(self) -> None:
        for effect in ("", EOFError("eof")):
            with self.subTest(effect=effect):
                kwargs: dict[str, Any] = (
                    {"return_value": effect} if isinstance(effect, str) else {"side_effect": effect}
                )
                with (
                    mock.patch.object(launcher, "_stdin_is_tty", return_value=True),
                    mock.patch.object(launcher.getpass, "getpass", **kwargs),
                    mock.patch.object(launcher.subprocess, "run") as run_mock,
                    contextlib.redirect_stdout(io.StringIO()) as stdout,
                    contextlib.redirect_stderr(io.StringIO()) as stderr,
                ):
                    code = launcher.main([])
                self.assertEqual(code, 2)
                run_mock.assert_not_called()
                self.assertTrue(stderr.getvalue().startswith("start_voice: error:"))
                self.assertEqual(stdout.getvalue(), "")

    def test_infisical_retrieves_only_groq_key_and_suppresses_cli_output(self) -> None:
        cli_result = subprocess.CompletedProcess(
            args=[],
            returncode=0,
            stdout=f"{FAKE_SECRET}\r\n",
            stderr="cli-warning-must-not-be-printed",
        )
        server_result = subprocess.CompletedProcess(args=[], returncode=0)
        cli_path = r"C:\Tools With Spaces\infisical.exe"
        with (
            mock.patch.dict(
                os.environ,
                {"PATH": "/usr/bin", "OPENAI_API_KEY": "keep-parent-key"},
                clear=True,
            ),
            mock.patch.object(
                launcher.subprocess, "run", side_effect=[cli_result, server_result]
            ) as run_mock,
            contextlib.redirect_stdout(io.StringIO()) as stdout,
            contextlib.redirect_stderr(io.StringIO()) as stderr,
        ):
            code = launcher.main(
                [
                    "--infisical",
                    "--secret-name",
                    "GROQ_API_KEY_2",
                    "--project-id",
                    "test-project-id",
                    "--infisical-cli",
                    cli_path,
                ]
            )
            self.assertNotIn("GROQ_API_KEY", os.environ)
            self.assertEqual(os.environ.get("OPENAI_API_KEY"), "keep-parent-key")

        self.assertEqual(code, 0)
        self.assertEqual(run_mock.call_count, 2)

        cli_args, cli_kwargs = run_mock.call_args_list[0]
        self.assertEqual(
            cli_args[0],
            [
                cli_path,
                "secrets",
                "get",
                "GROQ_API_KEY_2",
                "--plain",
                "--silent",
                "--projectId",
                "test-project-id",
                "--env",
                "dev",
                "--path",
                "/",
            ],
        )
        self.assertTrue(cli_kwargs["capture_output"])
        self.assertTrue(cli_kwargs["text"])
        self.assertEqual(cli_kwargs["encoding"], "utf-8")
        self.assertEqual(cli_kwargs["errors"], "replace")
        self.assertEqual(cli_kwargs["stdin"], subprocess.DEVNULL)
        self.assertFalse(cli_kwargs["check"])
        self.assertEqual(cli_kwargs["timeout"], launcher.INFISICAL_TIMEOUT_SECONDS)
        self.assertFalse(cli_kwargs.get("shell", False))

        server_args, server_kwargs = run_mock.call_args_list[1]
        self.assertEqual(server_args[0], EXPECTED_SERVER_COMMAND)
        self.assertEqual(server_kwargs["env"]["CALLBENCH_GROQ_VOICE_KEY"], FAKE_SECRET)
        self.assertEqual(server_kwargs["env"]["PATH"], "/usr/bin")
        self.assertEqual(server_kwargs["env"]["PYTHONPATH"], str(ROOT / "src"))
        self.assertNotIn("GROQ_API_KEY", server_kwargs["env"])
        self.assertNotIn("OPENAI_API_KEY", server_kwargs["env"])
        self.assertNotIn(FAKE_SECRET, " ".join(server_args[0]))
        combined_output = stdout.getvalue() + stderr.getvalue()
        self.assertNotIn(FAKE_SECRET, combined_output)
        self.assertNotIn("cli-warning-must-not-be-printed", combined_output)

    def test_infisical_default_cli_and_custom_env_path(self) -> None:
        cli_result = subprocess.CompletedProcess(
            args=[], returncode=0, stdout=f"{FAKE_SECRET}\n", stderr=""
        )
        server_result = subprocess.CompletedProcess(args=[], returncode=0)
        with mock.patch.object(
            launcher.subprocess, "run", side_effect=[cli_result, server_result]
        ) as run_mock:
            code = launcher.main(
                [
                    "--infisical",
                    "--project-id",
                    "proj-123",
                    "--env",
                    "staging",
                    "--path",
                    "/voice",
                    "--secret-name",
                    "GROQ_API_KEY",
                ]
            )
        self.assertEqual(code, 0)
        child_env = run_mock.call_args_list[1].kwargs["env"]
        self.assertEqual(child_env["CALLBENCH_GROQ_VOICE_KEY"], FAKE_SECRET)
        self.assertNotIn("GROQ_API_KEY", child_env)
        self.assertNotIn("GROQ_API_KEY_2", child_env)
        cli_command = run_mock.call_args_list[0].args[0]
        self.assertEqual(
            cli_command,
            [
                "infisical",
                "secrets",
                "get",
                "GROQ_API_KEY",
                "--plain",
                "--silent",
                "--projectId",
                "proj-123",
                "--env",
                "staging",
                "--path",
                "/voice",
            ],
        )

    def test_infisical_requires_explicit_secret_name_without_fallback(self) -> None:
        with (
            mock.patch.object(launcher.subprocess, "run") as run_mock,
            contextlib.redirect_stdout(io.StringIO()) as stdout,
            contextlib.redirect_stderr(io.StringIO()) as stderr,
        ):
            code = launcher.main(["--infisical", "--project-id", "test-project-id"])
        self.assertEqual(code, 2)
        run_mock.assert_not_called()
        self.assertIn("--secret-name", stderr.getvalue())
        self.assertIn("GROQ_API_KEY_2", stderr.getvalue())
        self.assertIn("GROQ_API_KEY", stderr.getvalue())
        self.assertEqual(stdout.getvalue(), "")

    def test_secret_name_requires_infisical(self) -> None:
        for value in ("GROQ_API_KEY_2", "GROQ_API_KEY"):
            with self.subTest(value=value):
                with (
                    mock.patch.object(launcher.subprocess, "run") as run_mock,
                    contextlib.redirect_stderr(io.StringIO()) as stderr,
                ):
                    code = launcher.main(["--secret-name", value])
                self.assertEqual(code, 2)
                run_mock.assert_not_called()
                self.assertIn("requires --infisical", stderr.getvalue())

    def test_infisical_requires_explicit_project_id(self) -> None:
        with (
            mock.patch.object(launcher.subprocess, "run") as run_mock,
            contextlib.redirect_stdout(io.StringIO()) as stdout,
            contextlib.redirect_stderr(io.StringIO()) as stderr,
        ):
            code = launcher.main(["--infisical", "--secret-name", "GROQ_API_KEY_2"])
        self.assertEqual(code, 2)
        run_mock.assert_not_called()
        self.assertIn("--project-id", stderr.getvalue())
        self.assertEqual(stdout.getvalue(), "")

    def test_infisical_rejects_malformed_project_id(self) -> None:
        for value in ("", "   ", "-leading-dash", "has space", "line\nbreak"):
            with self.subTest(value=value):
                with (
                    mock.patch.object(launcher.subprocess, "run") as run_mock,
                    contextlib.redirect_stderr(io.StringIO()) as stderr,
                ):
                    code = launcher.main(
                        [
                            "--infisical",
                            "--secret-name",
                            "GROQ_API_KEY_2",
                            f"--project-id={value}",
                        ]
                    )
                self.assertEqual(code, 2)
                run_mock.assert_not_called()
                self.assertIn("--project-id", stderr.getvalue())

    def test_infisical_only_options_require_infisical_flag(self) -> None:
        option_sets = [
            ["--secret-name", "GROQ_API_KEY_2"],
            ["--project-id", "test-project-id"],
            ["--infisical-cli", "infisical"],
            ["--env", "dev"],
            ["--path", "/"],
        ]
        for argv in option_sets:
            with self.subTest(argv=argv):
                with (
                    mock.patch.object(launcher.subprocess, "run") as run_mock,
                    contextlib.redirect_stderr(io.StringIO()) as stderr,
                ):
                    code = launcher.main(argv)
                self.assertEqual(code, 2)
                run_mock.assert_not_called()
                self.assertIn("requires --infisical", stderr.getvalue())

    def test_infisical_failures_do_not_print_raw_errors_or_cli_output(self) -> None:
        leak = "gsk_fake_must_never_print"
        flagged_stdout = f"{leak}\nraw-stdout-marker\n"
        flagged_stderr = f"Error: token={leak} raw-stderr-marker"
        cases: list[tuple[str, Any, str]] = [
            (
                "missing executable",
                FileNotFoundError("raw-exception-marker"),
                "Infisical CLI",
            ),
            (
                "nonzero exit",
                subprocess.CompletedProcess(
                    args=[],
                    returncode=1,
                    stdout=flagged_stdout,
                    stderr=flagged_stderr,
                ),
                "could not retrieve",
            ),
            (
                "timeout",
                subprocess.TimeoutExpired(
                    cmd=["infisical", "secrets", "get", "--token", leak], timeout=30
                ),
                "timed out",
            ),
            (
                "empty output",
                subprocess.CompletedProcess(
                    args=[], returncode=0, stdout="\n", stderr=flagged_stderr
                ),
                "unexpected output",
            ),
            (
                "multiline output",
                subprocess.CompletedProcess(
                    args=[], returncode=0, stdout=flagged_stdout, stderr=""
                ),
                "unexpected output",
            ),
            (
                "malformed secret",
                subprocess.CompletedProcess(
                    args=[], returncode=0, stdout="key with space\n", stderr=""
                ),
                "unexpected format",
            ),
        ]
        for secret_name in ("GROQ_API_KEY_2", "GROQ_API_KEY"):
            for label, outcome, expected_message in cases:
                with self.subTest(secret_name=secret_name, case=label):
                    kwargs: dict[str, Any] = (
                        {"side_effect": outcome}
                        if isinstance(outcome, BaseException)
                        else {"return_value": outcome}
                    )
                    with (
                        mock.patch.object(launcher.subprocess, "run", **kwargs) as run_mock,
                        contextlib.redirect_stdout(io.StringIO()) as stdout,
                        contextlib.redirect_stderr(io.StringIO()) as stderr,
                    ):
                        code = launcher.main(
                            [
                                "--infisical",
                                "--secret-name",
                                secret_name,
                                "--project-id",
                                "test-project-id",
                            ]
                        )
                    self.assertEqual(code, 2)
                    self.assertEqual(run_mock.call_count, 1)
                    output = stdout.getvalue() + stderr.getvalue()
                    self.assertIn(expected_message, output)
                    self.assertIn(secret_name, output)
                    for marker in (
                        leak,
                        "raw-stdout-marker",
                        "raw-stderr-marker",
                        "raw-exception-marker",
                        "key with space",
                        "Traceback",
                    ):
                        self.assertNotIn(marker, output)
                    self.assertTrue(output.startswith("start_voice: error:"))

    def test_missing_module_entrypoint_fails_closed_before_spawning(self) -> None:
        missing = ROOT / "src" / "callbench" / "missing_entrypoint.py"
        with (
            mock.patch.object(launcher, "MODULE_ENTRYPOINT", missing),
            mock.patch.object(launcher, "_prompt_for_secret", return_value=FAKE_SECRET),
            mock.patch.object(launcher.subprocess, "run") as run_mock,
            contextlib.redirect_stderr(io.StringIO()) as stderr,
        ):
            code = launcher.main([])
        self.assertEqual(code, 2)
        run_mock.assert_not_called()
        self.assertIn("entrypoint", stderr.getvalue())
        self.assertNotIn(FAKE_SECRET, stderr.getvalue())

    def test_child_spawn_failure_and_exit_status(self) -> None:
        with (
            mock.patch.object(launcher, "_prompt_for_secret", return_value=FAKE_SECRET),
            mock.patch.object(
                launcher.subprocess, "run", side_effect=OSError("raw-spawn-marker")
            ) as run_mock,
            contextlib.redirect_stdout(io.StringIO()) as stdout,
            contextlib.redirect_stderr(io.StringIO()) as stderr,
        ):
            code = launcher.main([])
        self.assertEqual(code, 1)
        self.assertEqual(run_mock.call_count, 1)
        self.assertNotIn("raw-spawn-marker", stdout.getvalue() + stderr.getvalue())
        self.assertNotIn(FAKE_SECRET, stdout.getvalue() + stderr.getvalue())

        for returncode, expected in ((3, 3), (0, 0), (-9, 1)):
            with self.subTest(returncode=returncode):
                completed = subprocess.CompletedProcess(args=[], returncode=returncode)
                with (
                    mock.patch.object(launcher, "_prompt_for_secret", return_value=FAKE_SECRET),
                    mock.patch.object(launcher.subprocess, "run", return_value=completed),
                    contextlib.redirect_stderr(io.StringIO()) as stderr,
                ):
                    code = launcher.main([])
                self.assertEqual(code, expected)
                if expected:
                    self.assertIn(f"status {expected}", stderr.getvalue())
                    self.assertNotIn(FAKE_SECRET, stderr.getvalue())
                else:
                    self.assertEqual(stderr.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
