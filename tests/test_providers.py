"""CB-202B multi-provider preset, CLI and protocol-quirk tests (100% offline)."""

from __future__ import annotations

import contextlib
import http.server
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, cast
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from callbench import cli as cli_module  # noqa: E402
from callbench.live_runner import run_live_attempt  # noqa: E402
from callbench.providers import (  # noqa: E402
    PROVIDER_PRESETS,
    effective_api_key_env,
    get_provider_preset,
    list_provider_presets,
    parse_header_args,
    resolve_adapter_config,
)
from callbench.runtime_adapter import (  # noqa: E402
    AdapterConfig,
    AdapterError,
    OpenAICompatAdapter,
    redact_secret,
)
from callbench.trace import write_json  # noqa: E402

DEFAULT_USAGE = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}

EXPECTED_PRESETS: dict[str, tuple[str, str, str | None, str | None, str]] = {
    "openai": (
        "OpenAI",
        "hosted",
        "https://api.openai.com/v1",
        "OPENAI_API_KEY",
        "max_tokens",
    ),
    "anthropic": (
        "Anthropic (OpenAI compat)",
        "hosted",
        "https://api.anthropic.com/v1",
        "ANTHROPIC_API_KEY",
        "max_tokens",
    ),
    "gemini": (
        "Google Gemini (OpenAI compat)",
        "hosted",
        "https://generativelanguage.googleapis.com/v1beta/openai",
        "GEMINI_API_KEY",
        "max_tokens",
    ),
    "deepseek": (
        "DeepSeek",
        "hosted",
        "https://api.deepseek.com/v1",
        "DEEPSEEK_API_KEY",
        "max_tokens",
    ),
    "openrouter": (
        "OpenRouter",
        "hosted",
        "https://openrouter.ai/api/v1",
        "OPENROUTER_API_KEY",
        "max_tokens",
    ),
    "xai": (
        "xAI / Grok",
        "hosted",
        "https://api.x.ai/v1",
        "XAI_API_KEY",
        "max_tokens",
    ),
    "groq": (
        "Groq",
        "hosted",
        "https://api.groq.com/openai/v1",
        "GROQ_API_KEY",
        "max_completion_tokens",
    ),
    "mistral": (
        "Mistral",
        "hosted",
        "https://api.mistral.ai/v1",
        "MISTRAL_API_KEY",
        "max_tokens",
    ),
    "together": (
        "Together AI",
        "hosted",
        "https://api.together.xyz/v1",
        "TOGETHER_API_KEY",
        "max_tokens",
    ),
    "fireworks": (
        "Fireworks AI",
        "hosted",
        "https://api.fireworks.ai/inference/v1",
        "FIREWORKS_API_KEY",
        "max_tokens",
    ),
    "azure": (
        "Azure OpenAI (v1)",
        "hosted",
        None,
        "AZURE_OPENAI_API_KEY",
        "max_tokens",
    ),
    "ollama": (
        "Ollama (local)",
        "local",
        "http://127.0.0.1:11434/v1",
        None,
        "max_tokens",
    ),
    "lmstudio": (
        "LM Studio (local)",
        "local",
        "http://127.0.0.1:1234/v1",
        None,
        "max_tokens",
    ),
    "vllm": (
        "vLLM (local)",
        "local",
        "http://127.0.0.1:8000/v1",
        None,
        "max_tokens",
    ),
    "llamacpp": (
        "llama.cpp server (local)",
        "local",
        "http://127.0.0.1:8080/v1",
        None,
        "max_tokens",
    ),
}

PRESET_DICT_KEYS = {
    "id",
    "display_name",
    "kind",
    "base_url",
    "default_api_key_env",
    "default_max_tokens_param",
    "default_auth_header",
    "notes",
}


def run_cli(
    *args: str,
    env_extra: dict[str, str] | None = None,
    env_remove: list[str] | None = None,
) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["PYTHONPATH"] = str(SRC) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    env.pop("CALLBENCH_SOURCE_SHA", None)
    env.pop("GITHUB_SHA", None)
    for name in env_remove or []:
        env.pop(name, None)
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


def chat_completion(
    content: str | None = None,
    *,
    tool_calls: list[dict[str, Any]] | None = None,
    role: str = "assistant",
    usage: dict[str, Any] | None = None,
    reasoning_content: str | None = None,
    reasoning: str | None = None,
) -> tuple[int, dict[str, str], bytes]:
    message: dict[str, Any] = {"role": role, "content": content}
    if tool_calls is not None:
        message["tool_calls"] = tool_calls
    if reasoning_content is not None:
        message["reasoning_content"] = reasoning_content
    if reasoning is not None:
        message["reasoning"] = reasoning
    payload: dict[str, Any] = {"choices": [{"index": 0, "message": message}]}
    if usage is not None:
        payload["usage"] = usage
    return (
        200,
        {"Content-Type": "application/json"},
        json.dumps(payload).encode("utf-8"),
    )


def tool_call(call_id: str, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": json.dumps(arguments)},
    }


def json_response(status: int, payload: Any) -> tuple[int, dict[str, str], bytes]:
    return status, {"Content-Type": "application/json"}, json.dumps(payload).encode("utf-8")


class _FakeHandler(http.server.BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        length_header = self.headers.get("Content-Length", "0")
        try:
            length = int(length_header)
        except ValueError:
            length = 0
        raw_body = self.rfile.read(length) if length > 0 else b""
        try:
            body = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            body = None
        record = {
            "path": self.path,
            "headers": {key.lower(): value for key, value in self.headers.items()},
            "body": body,
            "raw_body": raw_body,
        }
        records = self.server.records
        responder = self.server.responder
        records.append(record)
        try:
            status, headers, response_body = responder(record)
        except Exception as exc:  # pragma: no cover - server-side safety
            status = 500
            headers = {"Content-Type": "application/json"}
            response_body = json.dumps({"error": f"responder failed: {exc}"}).encode("utf-8")
        try:
            self.send_response(status)
            for key, value in headers.items():
                self.send_header(key, value)
            if not any(key.lower() == "content-length" for key in headers):
                self.send_header("Content-Length", str(len(response_body)))
            self.end_headers()
            self.wfile.write(response_body)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def log_message(self, format: str, *args: Any) -> None:
        return


class FakeOpenAIServer:
    def __init__(self, responder: Any) -> None:
        self.records: list[dict[str, Any]] = []
        self._httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _FakeHandler)
        self._httpd.daemon_threads = True
        self._httpd.records = self.records
        self._httpd.responder = responder
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{int(self._httpd.server_address[1])}/v1"

    def __enter__(self) -> FakeOpenAIServer:
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=2)


def final_text_responder(text: str = "Nothing changed.") -> Any:
    def responder(_record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
        return chat_completion(text, usage=DEFAULT_USAGE)

    return responder


def make_adapter(base_url: str, **overrides: Any) -> OpenAICompatAdapter:
    config_kwargs: dict[str, Any] = {"base_url": base_url, "model_id": "fake-model"}
    config_kwargs.update(overrides)
    return OpenAICompatAdapter(AdapterConfig(**config_kwargs))


class CallBenchProviderTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.temp_root = Path(temporary.name)

    def test_registry_exact_presets_and_to_dict(self) -> None:
        self.assertEqual(len(PROVIDER_PRESETS), 15)
        self.assertEqual(list(PROVIDER_PRESETS), list(EXPECTED_PRESETS))
        self.assertEqual(
            [preset.id for preset in list_provider_presets()],
            list(EXPECTED_PRESETS),
        )
        for provider_id, (
            display_name,
            kind,
            base_url,
            env_var,
            token_param,
        ) in EXPECTED_PRESETS.items():
            with self.subTest(provider_id=provider_id):
                preset = PROVIDER_PRESETS[provider_id]
                self.assertEqual(preset.id, provider_id)
                self.assertEqual(preset.display_name, display_name)
                self.assertEqual(preset.kind, kind)
                self.assertEqual(preset.base_url, base_url)
                self.assertEqual(preset.default_api_key_env, env_var)
                self.assertEqual(preset.default_max_tokens_param, token_param)
                self.assertEqual(preset.default_auth_header, "bearer")
                self.assertTrue(preset.notes)
                serialized = preset.to_dict()
                self.assertEqual(set(serialized), PRESET_DICT_KEYS)
                self.assertEqual(serialized["id"], provider_id)
                self.assertEqual(serialized["display_name"], display_name)
                self.assertEqual(serialized["kind"], kind)
                self.assertEqual(serialized["base_url"], base_url)
                self.assertEqual(serialized["default_api_key_env"], env_var)
                self.assertEqual(serialized["default_max_tokens_param"], token_param)
                self.assertEqual(serialized["default_auth_header"], "bearer")
                self.assertEqual(serialized["notes"], preset.notes)
                json.dumps(serialized)
        self.assertIsNone(PROVIDER_PRESETS["azure"].base_url)
        for local_id in ("ollama", "lmstudio", "vllm", "llamacpp"):
            self.assertEqual(PROVIDER_PRESETS[local_id].kind, "local")
            self.assertIsNone(PROVIDER_PRESETS[local_id].default_api_key_env)
        self.assertEqual(PROVIDER_PRESETS["groq"].default_max_tokens_param, "max_completion_tokens")

    def test_get_provider_preset_validation(self) -> None:
        self.assertEqual(get_provider_preset("openai").id, "openai")
        for bad in ("", "   ", "nope", "OPENAI"):
            with self.subTest(bad=bad), self.assertRaises(AdapterError) as caught:
                get_provider_preset(bad)
            self.assertEqual(caught.exception.error_kind, "config_error")
        with self.assertRaises(AdapterError) as caught:
            get_provider_preset(123)  # type: ignore[arg-type]
        self.assertEqual(caught.exception.error_kind, "config_error")

    def test_effective_api_key_env_precedence(self) -> None:
        self.assertIsNone(effective_api_key_env(None, None))
        self.assertIsNone(effective_api_key_env(None, None, no_api_key=True))
        self.assertEqual(effective_api_key_env("openai", None), "OPENAI_API_KEY")
        self.assertEqual(effective_api_key_env("azure", None), "AZURE_OPENAI_API_KEY")
        self.assertIsNone(effective_api_key_env("ollama", None))
        self.assertEqual(effective_api_key_env(None, "CUSTOM_KEY"), "CUSTOM_KEY")
        self.assertEqual(effective_api_key_env("openai", "CUSTOM_KEY"), "CUSTOM_KEY")
        self.assertIsNone(effective_api_key_env("openai", None, no_api_key=True))
        with self.assertRaises(AdapterError) as caught:
            effective_api_key_env("openai", "CUSTOM_KEY", no_api_key=True)
        self.assertEqual(caught.exception.error_kind, "config_error")
        with self.assertRaises(AdapterError) as caught:
            effective_api_key_env("unknown", None)
        self.assertEqual(caught.exception.error_kind, "config_error")

    def test_resolve_adapter_config_all_presets_and_azure(self) -> None:
        for provider_id, (
            _display_name,
            _kind,
            base_url,
            env_var,
            token_param,
        ) in EXPECTED_PRESETS.items():
            with self.subTest(provider_id=provider_id):
                kwargs: dict[str, Any] = {
                    "provider_id": provider_id,
                    "model_id": "test-model",
                }
                if provider_id == "azure":
                    with self.assertRaises(AdapterError) as caught:
                        resolve_adapter_config(**kwargs)
                    self.assertEqual(caught.exception.error_kind, "config_error")
                    self.assertIn("--base-url", caught.exception.message)
                    kwargs["base_url"] = "https://resource.openai.azure.com/openai/v1"
                    base_url = kwargs["base_url"]
                config = resolve_adapter_config(**kwargs)
                self.assertEqual(config.provider_id, provider_id)
                self.assertEqual(config.base_url, base_url)
                self.assertEqual(config.model_id, "test-model")
                self.assertEqual(config.api_key_env, env_var)
                self.assertEqual(config.max_tokens_param, token_param)
                self.assertEqual(config.auth_header, "bearer")
                self.assertEqual(config.temperature, 0.0)

        with self.assertRaises(AdapterError) as caught:
            resolve_adapter_config(
                provider_id="azure",
                base_url="https://resource.openai.azure.com/openai/v1?api-version=2024-10-21",
                model_id="deployment",
            )
        self.assertEqual(caught.exception.error_kind, "config_error")
        with self.assertRaises(AdapterError) as caught:
            resolve_adapter_config(provider_id="azure", base_url=None, model_id="deployment")
        self.assertEqual(caught.exception.error_kind, "config_error")
        with self.assertRaises(AdapterError) as caught:
            resolve_adapter_config(provider_id="nope", model_id="m")
        self.assertEqual(caught.exception.error_kind, "config_error")
        with self.assertRaises(AdapterError) as caught:
            resolve_adapter_config(provider_id=None, base_url=None, model_id="m")
        self.assertEqual(caught.exception.error_kind, "config_error")
        custom = resolve_adapter_config(
            provider_id=None,
            base_url="http://127.0.0.1:9/v1",
            model_id="custom-model",
        )
        self.assertIsNone(custom.provider_id)
        self.assertEqual(custom.base_url, "http://127.0.0.1:9/v1")
        self.assertIsNone(custom.api_key_env)
        self.assertEqual(custom.max_tokens_param, "max_tokens")
        self.assertEqual(custom.auth_header, "bearer")

    def test_resolve_adapter_config_override_precedence_and_validation(self) -> None:
        config = resolve_adapter_config(
            provider_id="groq",
            base_url="http://127.0.0.1:1234/v9",
            model_id="override-model",
            api_key_env="CUSTOM_GROQ_KEY",
            auth_header="x-api-key",
            max_tokens_param="max_tokens",
            extra_headers={"X-Test": "1"},
            timeout_s=1.5,
            max_wall_clock_s=3.0,
            max_turns=2,
            max_tool_calls=1,
            max_request_bytes=1000,
            max_response_bytes=2000,
            max_output_tokens=99,
            temperature=None,
        )
        self.assertEqual(config.provider_id, "groq")
        self.assertEqual(config.base_url, "http://127.0.0.1:1234/v9")
        self.assertEqual(config.model_id, "override-model")
        self.assertEqual(config.api_key_env, "CUSTOM_GROQ_KEY")
        self.assertEqual(config.auth_header, "x-api-key")
        self.assertEqual(config.max_tokens_param, "max_tokens")
        self.assertEqual(dict(config.extra_headers), {"X-Test": "1"})
        self.assertEqual(config.timeout_s, 1.5)
        self.assertEqual(config.max_wall_clock_s, 3.0)
        self.assertEqual(config.max_turns, 2)
        self.assertEqual(config.max_tool_calls, 1)
        self.assertEqual(config.max_request_bytes, 1000)
        self.assertEqual(config.max_response_bytes, 2000)
        self.assertEqual(config.max_output_tokens, 99)
        self.assertIsNone(config.temperature)

        no_key = resolve_adapter_config(
            provider_id="openai",
            model_id="m",
            no_api_key=True,
        )
        self.assertIsNone(no_key.api_key_env)
        self.assertEqual(no_key.base_url, "https://api.openai.com/v1")
        with self.assertRaises(AdapterError) as caught:
            resolve_adapter_config(
                provider_id="openai",
                model_id="m",
                api_key_env="CUSTOM_KEY",
                no_api_key=True,
            )
        self.assertEqual(caught.exception.error_kind, "config_error")

        bad_configs: list[dict[str, Any]] = [
            {"provider_id": ""},
            {"provider_id": "   "},
            {"max_tokens_param": "bad_param"},
            {"max_tokens_param": 123},
            {"auth_header": "basic"},
            {"auth_header": None},
        ]
        for overrides in bad_configs:
            with self.subTest(overrides=overrides), self.assertRaises(AdapterError) as caught:
                OpenAICompatAdapter(
                    AdapterConfig(
                        base_url="http://127.0.0.1:9/v1",
                        model_id="m",
                        **overrides,
                    )
                )
            self.assertEqual(caught.exception.error_kind, "config_error")

        with self.assertRaises(AdapterError) as caught:
            resolve_adapter_config(
                provider_id="openai",
                base_url="http://example.com/v1",
                model_id="m",
            )
        self.assertEqual(caught.exception.error_kind, "config_error")

    def test_parse_header_args_valid_and_invalid(self) -> None:
        self.assertEqual(parse_header_args(None), {})
        self.assertEqual(parse_header_args([]), {})
        valid = parse_header_args(
            [
                "HTTP-Referer: https://example.test",
                "X-Title:  CallBench\t ",
                "anthropic-workspace-id: ws-123",
                "X-Colon: a: b",
                "X-Tab-Internal: a\tb",
                "X-Empty: ",
            ]
        )
        self.assertEqual(
            valid,
            {
                "HTTP-Referer": "https://example.test",
                "X-Title": "CallBench",
                "anthropic-workspace-id": "ws-123",
                "X-Colon": "a: b",
                "X-Tab-Internal": "a\tb",
                "X-Empty": "",
            },
        )

        invalid_entries = [
            "NoColon",
            ": value",
            "X-Test : value",
            " X-Test: value",
            "X Test: value",
            "X(Test): value",
            "X@Test: value",
            "Authorization: Bearer evil",
            "authorization: Bearer evil",
            "api-key: evil",
            "API-KEY: evil",
            "x-api-key: evil",
            "X-API-KEY: evil",
            "Proxy-Authorization: Bearer evil",
            "Host: evil.test",
            "Content-Length: 10",
            "Content-Type: text/plain",
            "Transfer-Encoding: chunked",
            "Cookie: a=b",
            "X-Test: bad\x00value",
            "X-Test: bad\r\nvalue",
            "X-Test: bad\x7fvalue",
        ]
        for entry in invalid_entries:
            with self.subTest(entry=repr(entry)), self.assertRaises(AdapterError) as caught:
                parse_header_args([entry])
            self.assertEqual(caught.exception.error_kind, "config_error")

        with self.assertRaises(AdapterError) as caught:
            parse_header_args(["X-Test: a", "x-test: b"])
        self.assertEqual(caught.exception.error_kind, "config_error")
        with self.assertRaises(AdapterError) as caught:
            parse_header_args(["X-A: 1", "X-A: 2"])
        self.assertEqual(caught.exception.error_kind, "config_error")
        with self.assertRaises(AdapterError) as caught:
            parse_header_args([123])  # type: ignore[list-item]
        self.assertEqual(caught.exception.error_kind, "config_error")

    def test_cli_providers_table_and_json(self) -> None:
        secret_env = {
            "OPENAI_API_KEY": "sk-providers-secret-should-not-appear",
            "ANTHROPIC_API_KEY": "sk-ant-providers-secret-should-not-appear",
            "GROQ_API_KEY": "gsk-providers-secret-should-not-appear",
        }
        table = run_cli("providers", env_extra=secret_env)
        self.assertEqual(table.returncode, 0, table.stderr)
        self.assertEqual(table.stderr, "")
        for provider_id, (
            _display_name,
            kind,
            base_url,
            env_var,
            _token_param,
        ) in EXPECTED_PRESETS.items():
            self.assertIn(provider_id, table.stdout)
            self.assertIn(kind, table.stdout)
            if base_url is not None:
                self.assertIn(base_url, table.stdout)
            if env_var is not None:
                self.assertIn(env_var, table.stdout)
        self.assertIn("(requires --base-url)", table.stdout)
        self.assertIn("(none)", table.stdout)
        for secret in secret_env.values():
            self.assertNotIn(secret, table.stdout)

        as_json = run_cli("providers", "--json", env_extra=secret_env)
        self.assertEqual(as_json.returncode, 0, as_json.stderr)
        self.assertEqual(as_json.stderr, "")
        for secret in secret_env.values():
            self.assertNotIn(secret, as_json.stdout)
        document = json.loads(as_json.stdout)
        self.assertEqual(document["schema_version"], 1)
        self.assertEqual(len(document["providers"]), 15)
        self.assertEqual(
            [entry["id"] for entry in document["providers"]],
            list(EXPECTED_PRESETS),
        )
        for entry in document["providers"]:
            self.assertEqual(set(entry), PRESET_DICT_KEYS)
            expected = EXPECTED_PRESETS[entry["id"]]
            self.assertEqual(entry["display_name"], expected[0])
            self.assertEqual(entry["kind"], expected[1])
            self.assertEqual(entry["base_url"], expected[2])
            self.assertEqual(entry["default_api_key_env"], expected[3])
            self.assertEqual(entry["default_max_tokens_param"], expected[4])
            self.assertEqual(entry["default_auth_header"], "bearer")

    def test_cli_run_live_provider_defaults_overrides_and_custom_url(self) -> None:
        secret = "gsk-wire-secret-1234"
        groq_dir = self.temp_root / "groq-run"
        with FakeOpenAIServer(final_text_responder()) as server:
            result = run_cli(
                "run-live",
                "--output",
                str(groq_dir),
                "--case",
                "slot-lost",
                "--provider",
                "groq",
                "--base-url",
                server.base_url,
                "--model",
                "llama-3.3-70b-versatile",
                env_extra={"GROQ_API_KEY": secret},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(len(server.records), 1)
            request = server.records[0]
        body = request["body"]
        self.assertEqual(request["path"], "/v1/chat/completions")
        self.assertEqual(request["headers"].get("authorization"), f"Bearer {secret}")
        self.assertEqual(body["max_completion_tokens"], 512)
        self.assertNotIn("max_tokens", body)
        self.assertEqual(body["temperature"], 0.0)
        trace_text = (groq_dir / "traces" / "slot-lost--live-candidate.json").read_text(
            encoding="utf-8"
        )
        self.assertNotIn(secret, trace_text)
        trace = json.loads(trace_text)
        self.assertEqual(trace["manifest"]["runtime"]["provider_id"], "groq")
        self.assertEqual(trace["manifest"]["runtime"]["api_key_env"], "GROQ_API_KEY")

        override_dir = self.temp_root / "override-run"
        with FakeOpenAIServer(final_text_responder()) as server:
            result = run_cli(
                "run-live",
                "--output",
                str(override_dir),
                "--case",
                "slot-lost",
                "--provider",
                "groq",
                "--base-url",
                server.base_url,
                "--model",
                "llama-3.3-70b-versatile",
                "--max-tokens-param",
                "max_tokens",
                "--auth-header",
                "x-api-key",
                "--no-temperature",
                "--header",
                "X-Title: CallBench",
                env_extra={"GROQ_API_KEY": secret},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            request = server.records[0]
        body = request["body"]
        self.assertEqual(body["max_tokens"], 512)
        self.assertNotIn("max_completion_tokens", body)
        self.assertNotIn("temperature", body)
        self.assertEqual(request["headers"].get("x-api-key"), secret)
        self.assertNotIn("authorization", request["headers"])
        self.assertEqual(request["headers"].get("x-title"), "CallBench")

        openai_dir = self.temp_root / "openai-reasoning-run"
        openai_secret = "sk-openai-reasoning-secret-5678"
        with FakeOpenAIServer(final_text_responder()) as server:
            result = run_cli(
                "run-live",
                "--output",
                str(openai_dir),
                "--case",
                "slot-lost",
                "--provider",
                "openai",
                "--base-url",
                server.base_url,
                "--model",
                "o4-mini",
                "--max-tokens-param",
                "max_completion_tokens",
                "--no-temperature",
                env_extra={"OPENAI_API_KEY": openai_secret},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            request = server.records[0]
        self.assertEqual(request["body"]["max_completion_tokens"], 512)
        self.assertNotIn("max_tokens", request["body"])
        self.assertNotIn("temperature", request["body"])
        self.assertEqual(request["headers"].get("authorization"), f"Bearer {openai_secret}")
        trace_text = (openai_dir / "traces" / "slot-lost--live-candidate.json").read_text(
            encoding="utf-8"
        )
        self.assertNotIn(openai_secret, trace_text)
        self.assertEqual(json.loads(trace_text)["manifest"]["runtime"]["provider_id"], "openai")

        local_dir = self.temp_root / "local-run"
        with FakeOpenAIServer(final_text_responder()) as server:
            result = run_cli(
                "run-live",
                "--output",
                str(local_dir),
                "--case",
                "slot-lost",
                "--provider",
                "ollama",
                "--base-url",
                server.base_url,
                "--model",
                "llama3.2",
                env_remove=["OLLAMA_API_KEY"],
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            request = server.records[0]
        self.assertNotIn("authorization", request["headers"])
        self.assertEqual(request["body"]["max_tokens"], 512)
        trace = json.loads(
            (local_dir / "traces" / "slot-lost--live-candidate.json").read_text(encoding="utf-8")
        )
        self.assertEqual(trace["manifest"]["runtime"]["provider_id"], "ollama")
        self.assertIsNone(trace["manifest"]["runtime"]["api_key_env"])

        no_key_dir = self.temp_root / "no-key-run"
        with FakeOpenAIServer(final_text_responder()) as server:
            result = run_cli(
                "run-live",
                "--output",
                str(no_key_dir),
                "--case",
                "slot-lost",
                "--provider",
                "openai",
                "--base-url",
                server.base_url,
                "--model",
                "gpt-4o-mini",
                "--no-api-key",
                env_extra={"OPENAI_API_KEY": openai_secret},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            request = server.records[0]
        self.assertNotIn("authorization", request["headers"])
        trace = json.loads(
            (no_key_dir / "traces" / "slot-lost--live-candidate.json").read_text(encoding="utf-8")
        )
        self.assertIsNone(trace["manifest"]["runtime"]["api_key_env"])

        azure_dir = self.temp_root / "azure-run"
        azure_secret = "azure-secret-9012"
        with FakeOpenAIServer(final_text_responder()) as server:
            result = run_cli(
                "run-live",
                "--output",
                str(azure_dir),
                "--case",
                "slot-lost",
                "--provider",
                "azure",
                "--base-url",
                server.base_url,
                "--model",
                "gpt-4o-mini",
                env_extra={"AZURE_OPENAI_API_KEY": azure_secret},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            request = server.records[0]
        self.assertEqual(request["headers"].get("authorization"), f"Bearer {azure_secret}")
        trace = json.loads(
            (azure_dir / "traces" / "slot-lost--live-candidate.json").read_text(encoding="utf-8")
        )
        self.assertEqual(trace["manifest"]["runtime"]["provider_id"], "azure")

        custom_secret = "custom-secret-3456"
        custom_dir = self.temp_root / "custom-run"
        with FakeOpenAIServer(final_text_responder()) as server:
            result = run_cli(
                "run-live",
                "--output",
                str(custom_dir),
                "--case",
                "slot-lost",
                "--base-url",
                server.base_url,
                "--model",
                "custom-model",
                "--api-key-env",
                "CUSTOM_ENDPOINT_KEY",
                env_extra={"CUSTOM_ENDPOINT_KEY": custom_secret},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            request = server.records[0]
        self.assertEqual(request["headers"].get("authorization"), f"Bearer {custom_secret}")
        self.assertEqual(request["body"]["max_tokens"], 512)
        self.assertEqual(request["body"]["temperature"], 0.0)
        trace_text = (custom_dir / "traces" / "slot-lost--live-candidate.json").read_text(
            encoding="utf-8"
        )
        self.assertNotIn(custom_secret, trace_text)
        trace = json.loads(trace_text)
        self.assertNotIn("provider_id", trace["manifest"]["runtime"])
        self.assertEqual(trace["manifest"]["runtime"]["api_key_env"], "CUSTOM_ENDPOINT_KEY")

    def test_cli_run_live_config_errors_and_mutually_exclusive_flags(self) -> None:
        output_dir = self.temp_root / "never-written"
        missing_url = run_cli(
            "run-live",
            "--output",
            str(output_dir),
            "--model",
            "fake-model",
        )
        self.assertEqual(missing_url.returncode, 2)
        self.assertTrue(missing_url.stderr.startswith("callbench: error:"), missing_url.stderr)
        self.assertIn("--base-url", missing_url.stderr)
        self.assertNotIn("Traceback", missing_url.stderr)
        self.assertFalse(output_dir.exists())

        azure_missing = run_cli(
            "run-live",
            "--output",
            str(output_dir),
            "--model",
            "deployment",
            "--provider",
            "azure",
        )
        self.assertEqual(azure_missing.returncode, 2)
        self.assertTrue(azure_missing.stderr.startswith("callbench: error:"), azure_missing.stderr)
        self.assertIn("azure", azure_missing.stderr)
        self.assertIn("--base-url", azure_missing.stderr)
        self.assertFalse(output_dir.exists())

        azure_query = run_cli(
            "run-live",
            "--output",
            str(output_dir),
            "--model",
            "deployment",
            "--provider",
            "azure",
            "--base-url",
            "https://resource.openai.azure.com/openai/v1?api-version=2024-10-21",
        )
        self.assertEqual(azure_query.returncode, 2)
        self.assertTrue(azure_query.stderr.startswith("callbench: error:"), azure_query.stderr)
        self.assertNotIn("Traceback", azure_query.stderr)
        self.assertFalse(output_dir.exists())

        api_key_conflict = run_cli(
            "run-live",
            "--output",
            str(output_dir),
            "--model",
            "fake-model",
            "--base-url",
            "http://127.0.0.1:9/v1",
            "--api-key-env",
            "SOME_KEY",
            "--no-api-key",
        )
        self.assertEqual(api_key_conflict.returncode, 2)
        self.assertFalse(output_dir.exists())

        temperature_conflict = run_cli(
            "run-live",
            "--output",
            str(output_dir),
            "--model",
            "fake-model",
            "--base-url",
            "http://127.0.0.1:9/v1",
            "--temperature",
            "0.5",
            "--no-temperature",
        )
        self.assertEqual(temperature_conflict.returncode, 2)
        self.assertFalse(output_dir.exists())

    def test_wire_max_completion_tokens_and_temperature_fields(self) -> None:
        with FakeOpenAIServer(final_text_responder("ok")) as server:
            adapter = make_adapter(
                server.base_url,
                max_tokens_param="max_completion_tokens",
                temperature=None,
                max_output_tokens=77,
            )
            response = adapter.complete([{"role": "user", "content": "hi"}], [])
            self.assertEqual(response.content, "ok")
            body = server.records[0]["body"]
        self.assertEqual(body["max_completion_tokens"], 77)
        self.assertNotIn("max_tokens", body)
        self.assertNotIn("temperature", body)

        with FakeOpenAIServer(final_text_responder("ok")) as server:
            adapter = make_adapter(server.base_url, max_output_tokens=88)
            adapter.complete([{"role": "user", "content": "hi"}], [])
            body = server.records[0]["body"]
        self.assertEqual(body["max_tokens"], 88)
        self.assertNotIn("max_completion_tokens", body)
        self.assertEqual(body["temperature"], 0.0)

    def test_redact_secret_auth_headers_and_cli_stderr(self) -> None:
        self.assertEqual(
            redact_secret("Authorization: Bearer abc.def-123", "abc.def-123"),
            "Authorization: [REDACTED]",
        )
        self.assertEqual(
            redact_secret("api-key: sk-abc123", "sk-abc123"),
            "api-key: [REDACTED]",
        )
        self.assertEqual(redact_secret("x-api-key: sk-abc123"), "x-api-key: [REDACTED]")
        self.assertEqual(redact_secret("API-KEY: sk-abc123"), "API-KEY: [REDACTED]")
        self.assertEqual(redact_secret("X-API-KEY: sk-abc123"), "X-API-KEY: [REDACTED]")
        self.assertEqual(
            redact_secret('{"error":"bad api-key: sk-live-xyz"}'),
            '{"error":"bad api-key: [REDACTED]"}',
        )

        for style in ("api-key", "x-api-key"):
            with self.subTest(style=style):
                secret = f"sk-auth-{style}-secret-9999"
                body = json.dumps(
                    {
                        "error": (
                            f"invalid credential {style}: {secret} and api-key: {secret} "
                            f"and x-api-key: {secret}"
                        )
                    }
                ).encode("utf-8")

                def responder(
                    _record: dict[str, Any], payload_body: bytes = body
                ) -> tuple[int, dict[str, str], bytes]:
                    return 401, {"Content-Type": "application/json"}, payload_body

                with (
                    mock.patch.dict(os.environ, {"CB_AUTH_HEADER_KEY": secret}, clear=False),
                    FakeOpenAIServer(responder) as server,
                ):
                    adapter = make_adapter(
                        server.base_url,
                        api_key_env="CB_AUTH_HEADER_KEY",
                        auth_header=style,
                    )
                    with self.assertRaises(AdapterError) as caught:
                        adapter.complete([{"role": "user", "content": "hi"}], [])
                    request_headers = server.records[0]["headers"]
                self.assertEqual(caught.exception.error_kind, "http_4xx")
                self.assertEqual(caught.exception.status_code, 401)
                self.assertNotIn(secret, caught.exception.message)
                self.assertNotIn("secret-9999", caught.exception.message)
                self.assertIn("[REDACTED]", caught.exception.message)
                self.assertEqual(request_headers.get(style), secret)
                self.assertNotIn("authorization", request_headers)

                with (
                    mock.patch.dict(os.environ, {"CB_AUTH_HEADER_KEY": secret}, clear=False),
                    FakeOpenAIServer(responder) as server,
                ):
                    adapter = make_adapter(
                        server.base_url,
                        api_key_env="CB_AUTH_HEADER_KEY",
                        auth_header=style,
                    )
                    trace = run_live_attempt("slot-lost", adapter, build_id="candidate")
                trace_dict = trace.to_dict()
                self.assertEqual(trace_dict["manifest"]["runtime"]["error_kind"], "http_4xx")
                self.assertNotIn(secret, trace_dict["manifest"]["runtime"]["error_message"])
                saved = self.temp_root / f"auth-{style}.json"
                write_json(saved, trace_dict)
                saved_text = saved.read_text(encoding="utf-8")
                self.assertNotIn(secret, saved_text)
                self.assertNotIn("secret-9999", saved_text)

        for error_kind in ("config_error", "http_4xx"):
            with self.subTest(error_kind=error_kind):
                secret = "sk-cli-preset-secret-9999"
                stderr = io.StringIO()
                output_dir = self.temp_root / f"cli-stderr-{error_kind}"
                with (
                    mock.patch.dict(os.environ, {"OPENAI_API_KEY": secret}, clear=False),
                    mock.patch.object(
                        cli_module,
                        "OpenAICompatAdapter",
                        side_effect=AdapterError(
                            error_kind,
                            f"boom {secret} api-key: {secret} x-api-key: {secret}",
                        ),
                    ),
                    contextlib.redirect_stderr(stderr),
                ):
                    code = cli_module.main(
                        [
                            "run-live",
                            "--output",
                            str(output_dir),
                            "--case",
                            "slot-lost",
                            "--provider",
                            "openai",
                            "--model",
                            "gpt-4o-mini",
                        ]
                    )
                self.assertEqual(code, 2)
                self.assertTrue(stderr.getvalue().startswith("callbench: error:"))
                self.assertNotIn(secret, stderr.getvalue())
                self.assertNotIn("secret-9999", stderr.getvalue())
                self.assertIn("[REDACTED]", stderr.getvalue())
                self.assertFalse(output_dir.exists())

    def test_headers_wire_and_cli_header_rejections(self) -> None:
        headers = {
            "HTTP-Referer": "https://callbench.test/docs",
            "X-Title": "CallBench",
            "anthropic-workspace-id": "ws-123",
        }
        with FakeOpenAIServer(final_text_responder()) as server:
            adapter = make_adapter(server.base_url, extra_headers=headers)
            adapter.complete([{"role": "user", "content": "hi"}], [])
            request_headers = server.records[0]["headers"]
        self.assertEqual(request_headers.get("http-referer"), "https://callbench.test/docs")
        self.assertEqual(request_headers.get("x-title"), "CallBench")
        self.assertEqual(request_headers.get("anthropic-workspace-id"), "ws-123")

        wire_dir = self.temp_root / "header-wire-run"
        with FakeOpenAIServer(final_text_responder()) as server:
            result = run_cli(
                "run-live",
                "--output",
                str(wire_dir),
                "--case",
                "slot-lost",
                "--base-url",
                server.base_url,
                "--model",
                "fake-model",
                "--no-api-key",
                "--header",
                "HTTP-Referer: https://callbench.test/cli",
                "--header",
                "X-Title: CallBench CLI",
                "--header",
                "anthropic-workspace-id: ws-cli",
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            request_headers = server.records[0]["headers"]
        self.assertEqual(request_headers.get("http-referer"), "https://callbench.test/cli")
        self.assertEqual(request_headers.get("x-title"), "CallBench CLI")
        self.assertEqual(request_headers.get("anthropic-workspace-id"), "ws-cli")

        bad_header_args: list[list[str]] = [
            ["--header", "Authorization: Bearer evil"],
            ["--header", "authorization: Bearer evil"],
            ["--header", "api-key: evil"],
            ["--header", "X-API-KEY: evil"],
            ["--header", "Cookie: a=b"],
            ["--header", "Proxy-Authorization: Bearer evil"],
            ["--header", "Host: evil.test"],
            ["--header", "Content-Type: text/plain"],
            ["--header", "NoColon"],
            ["--header", "X-Test : value"],
            ["--header", " X-Test: value"],
            ["--header", "X(Test): value"],
            ["--header", "X-Test: bad\x00value"],
            ["--header", "X-Test: bad\r\nvalue"],
            ["--header", "X-Test: a", "--header", "x-test: b"],
        ]
        for extra_args in bad_header_args:
            with self.subTest(extra_args=extra_args):
                stderr = io.StringIO()
                output_dir = self.temp_root / "bad-header-output"
                with contextlib.redirect_stderr(stderr):
                    code = cli_module.main(
                        [
                            "run-live",
                            "--output",
                            str(output_dir),
                            "--case",
                            "slot-lost",
                            "--base-url",
                            "http://127.0.0.1:9/v1",
                            "--model",
                            "fake-model",
                            *extra_args,
                        ]
                    )
                self.assertEqual(code, 2)
                self.assertTrue(
                    stderr.getvalue().startswith("callbench: error:"), stderr.getvalue()
                )
                self.assertFalse(output_dir.exists())

    def test_message_reasoning_echoed_in_memory_only(self) -> None:
        with FakeOpenAIServer(
            lambda _record: chat_completion(
                "No change.",
                usage=DEFAULT_USAGE,
                reasoning_content="RC-DIRECT",
                reasoning="R-DIRECT",
            )
        ) as server:
            adapter = make_adapter(server.base_url)
            response = adapter.complete([{"role": "user", "content": "hi"}], [])
        self.assertEqual(response.content, "No change.")
        self.assertEqual(response.raw_assistant_message["reasoning_content"], "RC-DIRECT")
        self.assertEqual(response.raw_assistant_message["reasoning"], "R-DIRECT")
        self.assertNotIn("R-DIRECT", response.content or "")
        self.assertNotIn("RC-DIRECT", response.content or "")

        with FakeOpenAIServer(
            lambda _record: (
                200,
                {"Content-Type": "application/json"},
                json.dumps(
                    {
                        "choices": [
                            {
                                "message": {
                                    "role": "assistant",
                                    "content": "ok",
                                    "reasoning": 123,
                                    "reasoning_content": None,
                                }
                            }
                        ]
                    }
                ).encode("utf-8"),
            )
        ) as server:
            adapter = make_adapter(server.base_url)
            response = adapter.complete([{"role": "user", "content": "hi"}], [])
        self.assertNotIn("reasoning", response.raw_assistant_message)
        self.assertNotIn("reasoning_content", response.raw_assistant_message)

        state = {"calls": 0}

        def responder(record: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
            state["calls"] += 1
            if state["calls"] == 1:
                return chat_completion(
                    None,
                    tool_calls=[tool_call("call-1", "get_booking", {})],
                    usage=DEFAULT_USAGE,
                    reasoning_content="HIDDEN-RC",
                    reasoning="HIDDEN-R",
                )
            return chat_completion(
                "I did not change the booking.",
                usage=DEFAULT_USAGE,
                reasoning_content="FINAL-RC",
                reasoning="FINAL-R",
            )

        with FakeOpenAIServer(responder) as server:
            adapter = make_adapter(server.base_url)
            trace = run_live_attempt("slot-lost", adapter, build_id="candidate")
        trace_dict = trace.to_dict()
        public_events = [
            event
            for event in trace_dict["events"]
            if event["type"] == "conversation.assistant_delivered"
        ]
        self.assertEqual(len(public_events), 1)
        self.assertEqual(public_events[0]["payload"]["text"], "I did not change the booking.")
        trace_json = json.dumps(trace_dict, ensure_ascii=False)
        for hidden in ("HIDDEN-RC", "HIDDEN-R", "FINAL-RC", "FINAL-R"):
            self.assertNotIn(hidden, trace_json)
        second_messages = server.records[1]["body"]["messages"]
        assistant_messages = [
            message
            for message in second_messages
            if isinstance(message, dict) and message.get("role") == "assistant"
        ]
        self.assertEqual(len(assistant_messages), 1)
        self.assertEqual(assistant_messages[0]["reasoning_content"], "HIDDEN-RC")
        self.assertEqual(assistant_messages[0]["reasoning"], "HIDDEN-R")
        self.assertEqual(len(assistant_messages[0]["tool_calls"]), 1)

    def test_manifest_provider_id_and_trace_secret_hygiene(self) -> None:
        secret = "sk-trace-provider-secret-4321"
        header_value = "TRACE-HEADER-VALUE-SECRET"
        header_url = "https://trace-header-secret.test/path"
        with (
            mock.patch.dict(os.environ, {"CB_TRACE_SECRET_KEY": secret}, clear=False),
            FakeOpenAIServer(final_text_responder()) as server,
        ):
            config = resolve_adapter_config(
                provider_id="groq",
                base_url=server.base_url,
                model_id="trace-model",
                api_key_env="CB_TRACE_SECRET_KEY",
                extra_headers={"X-Title": header_value, "HTTP-Referer": header_url},
            )
            trace = run_live_attempt(
                "slot-lost",
                OpenAICompatAdapter(config),
                build_id="candidate",
            )
        trace_dict = trace.to_dict()
        self.assertEqual(trace_dict["manifest"]["runtime"]["provider_id"], "groq")
        saved = self.temp_root / "provider-trace.json"
        write_json(saved, trace_dict)
        saved_text = saved.read_text(encoding="utf-8")
        for secret_value in (secret, header_value, header_url):
            self.assertNotIn(secret_value, saved_text)

        with FakeOpenAIServer(final_text_responder()) as server:
            adapter = make_adapter(
                server.base_url,
                extra_headers={"X-Title": header_value},
            )
            plain_trace = run_live_attempt("slot-lost", adapter, build_id="candidate")
        plain_dict = plain_trace.to_dict()
        self.assertNotIn("provider_id", plain_dict["manifest"]["runtime"])
        plain_saved = self.temp_root / "plain-trace.json"
        write_json(plain_saved, plain_dict)
        self.assertNotIn(header_value, plain_saved.read_text(encoding="utf-8"))

    def test_cb202b_r01_1_missing_colon_header_does_not_echo_raw_entry(self) -> None:
        with self.assertRaises(AdapterError) as ctx:
            parse_header_args(["badheader-secret\nline2"])
        self.assertEqual(ctx.exception.error_kind, "config_error")
        self.assertNotIn("badheader", ctx.exception.message)
        self.assertNotIn("secret", ctx.exception.message)
        self.assertNotIn("line2", ctx.exception.message)
        self.assertEqual(ctx.exception.message, "header must use the 'Name: Value' format")

        stderr = io.StringIO()
        raw_secret = "sk-hdr$dollar@at\nline2"
        with (
            mock.patch.dict(os.environ, {"OPENAI_API_KEY": raw_secret}, clear=False),
            contextlib.redirect_stderr(stderr),
        ):
            code = cli_module.main(
                [
                    "run-live",
                    "--output",
                    str(self.temp_root / "hdr-err"),
                    "--provider",
                    "openai",
                    "--model",
                    "gpt-4o-mini",
                    "--header",
                    f"badheader-{raw_secret}",
                ]
            )
        self.assertEqual(code, 2)
        output = stderr.getvalue()
        self.assertNotIn("badheader", output)
        self.assertNotIn("sk-hdr", output)
        self.assertNotIn("line2", output)
        self.assertIn("header must use the 'Name: Value' format", output)

    def test_cb202b_r01_2_resolve_adapter_config_rejects_unhashable_options(self) -> None:
        with self.assertRaises(AdapterError) as auth_ctx:
            resolve_adapter_config(
                base_url="http://127.0.0.1:9/v1",
                model_id="m",
                auth_header=cast(Any, []),
            )
        self.assertEqual(auth_ctx.exception.error_kind, "config_error")

        with self.assertRaises(AdapterError) as tok_ctx:
            resolve_adapter_config(
                base_url="http://127.0.0.1:9/v1",
                model_id="m",
                max_tokens_param=cast(Any, []),
            )
        self.assertEqual(tok_ctx.exception.error_kind, "config_error")


if __name__ == "__main__":
    unittest.main()
