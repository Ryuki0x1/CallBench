"""Isolated worker process for one bounded CallBench speech request."""

from __future__ import annotations

import contextlib
import json
import sys
from typing import Any, cast

from .speech import SpeechError, _perform_speech_request

_MAX_WORKER_STDIN_BYTES = 131_072


def _write_error_kind(kind: str) -> None:
    payload = json.dumps({"error_kind": kind}, separators=(",", ":")).encode("utf-8")
    with contextlib.suppress(Exception):
        sys.stderr.buffer.write(payload)
        sys.stderr.buffer.flush()


def main() -> int:
    try:
        raw = sys.stdin.buffer.read(_MAX_WORKER_STDIN_BYTES + 1)
        if len(raw) > _MAX_WORKER_STDIN_BYTES:
            raise SpeechError("config_error", "voice worker request is invalid")
        parsed: Any = json.loads(raw.decode("utf-8"))
        if not isinstance(parsed, dict):
            raise SpeechError("config_error", "voice worker request is invalid")
        request = cast(dict[str, Any], parsed)
        url = request.get("url")
        body_text = request.get("body")
        api_key = request.get("api_key")
        timeout_s = request.get("timeout_s")
        max_bytes = request.get("max_bytes")
        if (
            not isinstance(url, str)
            or not isinstance(body_text, str)
            or not isinstance(api_key, str)
            or isinstance(timeout_s, bool)
            or not isinstance(timeout_s, (int, float))
            or timeout_s <= 0
            or isinstance(max_bytes, bool)
            or not isinstance(max_bytes, int)
            or max_bytes < 1
        ):
            raise SpeechError("config_error", "voice worker request is invalid")
        audio = _perform_speech_request(
            url=url,
            body=body_text.encode("utf-8"),
            api_key=api_key,
            timeout_s=float(timeout_s),
            max_bytes=max_bytes,
        )
        sys.stdout.buffer.write(audio)
        sys.stdout.buffer.flush()
        return 0
    except SpeechError as exc:
        _write_error_kind(exc.error_kind)
        return 1
    except Exception:
        _write_error_kind("network_error")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
