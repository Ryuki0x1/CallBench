#!/usr/bin/env python3
"""Start the local CallBench voice bridge with a privately supplied voice key.

The launcher obtains the key in one of two ways:

* hidden interactive ``getpass`` input from a real terminal, or
* ``--infisical`` single-secret retrieval through the Infisical CLI with an
  explicit ``--secret-name``.

The key is passed only as ``CALLBENCH_GROQ_VOICE_KEY`` in the child process
environment to ``python -m callbench serve --voice-provider groq``. It is never
written to disk, placed in argv, or added to the parent process environment.
"""

from __future__ import annotations

import argparse
import getpass
import os
import subprocess
import sys
import warnings
from collections.abc import Sequence
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
MODULE_ENTRYPOINT = SRC / "callbench" / "__main__.py"
VOICE_KEY_ENV = "CALLBENCH_GROQ_VOICE_KEY"
INFISICAL_SECRET_NAMES = ("GROQ_API_KEY_2", "GROQ_API_KEY")
INFISICAL_TIMEOUT_SECONDS = 30
DEFAULT_INFISICAL_ENV = "dev"
DEFAULT_INFISICAL_PATH = "/"
DEFAULT_INFISICAL_CLI = "infisical"

# Only non-credential OS variables needed to start a Python child are inherited.
# The child starts from an empty environment so unrelated credentials are never passed.
_OS_ENV_ALLOWLIST = (
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "SYSTEMDRIVE",
    "HOMEDRIVE",
    "HOMEPATH",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "COMMONPROGRAMFILES(X86)",
    "TEMP",
    "TMP",
    "OS",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
)


class LauncherError(Exception):
    """A safe, user-facing launcher failure without secret or raw CLI output."""

    def __init__(self, message: str, *, exit_code: int = 2) -> None:
        super().__init__(message)
        self.exit_code = exit_code


def _stdin_is_tty() -> bool:
    try:
        return bool(sys.stdin is not None and sys.stdin.isatty())
    except (AttributeError, OSError, ValueError):
        return False


def _has_control_character(value: str) -> bool:
    return any(ord(character) < 32 or ord(character) == 127 for character in value)


def _validate_secret(raw: str, *, label: str = VOICE_KEY_ENV) -> str:
    secret = raw.strip()
    if not secret:
        raise LauncherError(f"{label} is empty.")
    if any(character.isspace() or _has_control_character(character) for character in secret):
        raise LauncherError(f"{label} has an unexpected format.")
    return secret


def _prompt_for_secret() -> str:
    if not _stdin_is_tty():
        raise LauncherError(
            "a secure interactive terminal is required for hidden input; "
            "run from a real terminal or use --infisical."
        )
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            raw = getpass.getpass("Groq voice API key (hidden): ")
    except getpass.GetPassWarning:
        raise LauncherError("hidden terminal input is unavailable; refusing to continue.") from None
    except (EOFError, OSError):
        raise LauncherError(f"could not read {VOICE_KEY_ENV} from the terminal.") from None
    return _validate_secret(raw, label=VOICE_KEY_ENV)


def _fetch_secret_from_infisical(
    *, executable: str, project_id: str, env: str, path: str, secret_name: str
) -> str:
    command = [
        executable,
        "secrets",
        "get",
        secret_name,
        "--plain",
        "--silent",
        "--projectId",
        project_id,
        "--env",
        env,
        "--path",
        path,
    ]
    try:
        completed = subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
            timeout=INFISICAL_TIMEOUT_SECONDS,
        )
    except FileNotFoundError:
        raise LauncherError(
            f"could not run the Infisical CLI to retrieve {secret_name}; check --infisical-cli."
        ) from None
    except subprocess.TimeoutExpired:
        raise LauncherError(f"timed out while retrieving {secret_name} from Infisical.") from None
    except OSError:
        raise LauncherError(
            f"could not run the Infisical CLI to retrieve {secret_name}; check --infisical-cli."
        ) from None
    if completed.returncode != 0:
        raise LauncherError(
            f"could not retrieve {secret_name} from Infisical; "
            "check sign-in, --project-id, environment, and secret access."
        )
    output = completed.stdout if isinstance(completed.stdout, str) else ""
    lines = [line.strip() for line in output.splitlines() if line.strip()]
    if len(lines) != 1:
        raise LauncherError(f"unexpected output while retrieving {secret_name} from Infisical.")
    return _validate_secret(lines[0], label=secret_name)


def build_child_env(secret: str) -> dict[str, str]:
    """Build the minimal child environment, adding only the private voice key."""

    child_env: dict[str, str] = {}
    for name in _OS_ENV_ALLOWLIST:
        value = os.environ.get(name)
        if value:
            child_env[name] = value
    child_env["PYTHONPATH"] = str(SRC)
    child_env["PYTHONUTF8"] = "1"
    child_env[VOICE_KEY_ENV] = secret
    return child_env


def _run_server(secret: str) -> int:
    if not MODULE_ENTRYPOINT.is_file():
        raise LauncherError(
            "CallBench module entrypoint was not found; run from the repository checkout."
        )
    command = [sys.executable, "-m", "callbench", "serve", "--voice-provider", "groq"]
    child_env = build_child_env(secret)
    try:
        completed = subprocess.run(
            command,
            cwd=str(ROOT),
            env=child_env,
            check=False,
        )
    except OSError:
        raise LauncherError(
            "could not start the CallBench server with this Python interpreter.", exit_code=1
        ) from None
    if completed.returncode != 0:
        exit_code = completed.returncode if completed.returncode > 0 else 1
        print(f"start_voice: CallBench server exited with status {exit_code}.", file=sys.stderr)
        return exit_code
    return 0


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="start_voice.py",
        description=(
            "Start the local CallBench loopback bridge with the Groq voice provider. "
            "The voice key is read with hidden terminal input or from an explicitly named "
            "Infisical secret and is passed only as CALLBENCH_GROQ_VOICE_KEY in the child "
            "process environment."
        ),
    )
    parser.add_argument(
        "--infisical",
        action="store_true",
        help="Read one Groq key through the Infisical CLI instead of prompting.",
    )
    parser.add_argument(
        "--secret-name",
        choices=INFISICAL_SECRET_NAMES,
        help="Required with --infisical: exact Infisical source secret name.",
    )
    parser.add_argument(
        "--project-id",
        default=None,
        metavar="PROJECT_ID",
        help="Infisical project ID (required with --infisical; never stored in this repository).",
    )
    parser.add_argument(
        "--infisical-cli",
        default=None,
        metavar="EXECUTABLE",
        help="Path or name of the Infisical CLI executable (default: infisical).",
    )
    parser.add_argument(
        "--env",
        default=None,
        metavar="ENVIRONMENT",
        help="Infisical environment for --infisical (default: dev).",
    )
    parser.add_argument(
        "--path",
        default=None,
        metavar="SECRET_PATH",
        help="Infisical secret path for --infisical (default: /).",
    )
    return parser


def _parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = _build_parser()
    args = parser.parse_args(argv)
    if not args.infisical:
        for label, value in (
            ("--secret-name", args.secret_name),
            ("--project-id", args.project_id),
            ("--infisical-cli", args.infisical_cli),
            ("--env", args.env),
            ("--path", args.path),
        ):
            if value is not None:
                raise LauncherError(f"{label} requires --infisical.")
        return args

    if args.secret_name is None:
        raise LauncherError(
            "--infisical requires an explicit --secret-name (GROQ_API_KEY_2 or GROQ_API_KEY)."
        )
    if args.project_id is None:
        raise LauncherError("--infisical requires an explicit --project-id.")
    project_id = str(args.project_id).strip()
    if (
        not project_id
        or project_id.startswith("-")
        or any(character.isspace() for character in project_id)
        or _has_control_character(project_id)
    ):
        raise LauncherError("--project-id must be a non-empty project ID.")

    executable = (
        str(args.infisical_cli) if args.infisical_cli is not None else DEFAULT_INFISICAL_CLI
    )
    if not executable.strip():
        raise LauncherError("--infisical-cli must not be empty.")

    env = str(args.env) if args.env is not None else DEFAULT_INFISICAL_ENV
    if (
        not env
        or env.startswith("-")
        or any(character.isspace() for character in env)
        or _has_control_character(env)
    ):
        raise LauncherError("--env must be a non-empty environment name.")

    path = str(args.path) if args.path is not None else DEFAULT_INFISICAL_PATH
    if not path or path.startswith("-") or _has_control_character(path):
        raise LauncherError("--path must be a non-empty secret path.")

    args.project_id = project_id
    args.infisical_cli = executable
    args.env = env
    args.path = path
    return args


def main(argv: Sequence[str] | None = None) -> int:
    try:
        args = _parse_args(argv)
        if args.infisical:
            secret = _fetch_secret_from_infisical(
                executable=args.infisical_cli,
                project_id=args.project_id,
                env=args.env,
                path=args.path,
                secret_name=args.secret_name,
            )
        else:
            secret = _prompt_for_secret()
        return _run_server(secret)
    except LauncherError as exc:
        print(f"start_voice: error: {exc}", file=sys.stderr)
        return exc.exit_code
    except KeyboardInterrupt:
        print("", file=sys.stderr)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
