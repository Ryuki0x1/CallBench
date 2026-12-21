"""Zero-dependency provider preset registry and CLI configuration resolution."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Literal

from .runtime_adapter import (
    FORBIDDEN_HEADERS,
    HEADER_NAME_RE,
    AdapterConfig,
    AdapterError,
    validate_base_url,
)
from .speech import VOICE_API_KEY_ENV, is_voice_key_env

ProviderKind = Literal["hosted", "local"]
MaxTokensParam = Literal["max_tokens", "max_completion_tokens"]
AuthHeaderStyle = Literal["bearer", "api-key", "x-api-key"]


@dataclass(frozen=True)
class ProviderPreset:
    """Declarative defaults for one verified OpenAI-compatible provider."""

    id: str
    display_name: str
    kind: ProviderKind
    base_url: str | None
    default_api_key_env: str | None
    default_max_tokens_param: MaxTokensParam = "max_tokens"
    default_auth_header: AuthHeaderStyle = "bearer"
    notes: str = ""

    def to_dict(self) -> dict[str, str | None]:
        return {
            "id": self.id,
            "display_name": self.display_name,
            "kind": self.kind,
            "base_url": self.base_url,
            "default_api_key_env": self.default_api_key_env,
            "default_max_tokens_param": self.default_max_tokens_param,
            "default_auth_header": self.default_auth_header,
            "notes": self.notes,
        }


PROVIDER_PRESETS: Mapping[str, ProviderPreset] = {
    "openai": ProviderPreset(
        id="openai",
        display_name="OpenAI",
        kind="hosted",
        base_url="https://api.openai.com/v1",
        default_api_key_env="OPENAI_API_KEY",
        notes="Reasoning models (o1/o3/o4-mini): pass "
        "--max-tokens-param max_completion_tokens --no-temperature.",
    ),
    "anthropic": ProviderPreset(
        id="anthropic",
        display_name="Anthropic (OpenAI compat)",
        kind="hosted",
        base_url="https://api.anthropic.com/v1",
        default_api_key_env="ANTHROPIC_API_KEY",
        notes="Testing/evaluation compat layer; pass anthropic-workspace-id via --header if required.",
    ),
    "gemini": ProviderPreset(
        id="gemini",
        display_name="Google Gemini (OpenAI compat)",
        kind="hosted",
        base_url="https://generativelanguage.googleapis.com/v1beta/openai",
        default_api_key_env="GEMINI_API_KEY",
        notes='Normalizes role: "model" and uses non-streaming tool_calls.',
    ),
    "deepseek": ProviderPreset(
        id="deepseek",
        display_name="DeepSeek",
        kind="hosted",
        base_url="https://api.deepseek.com/v1",
        default_api_key_env="DEEPSEEK_API_KEY",
        notes="Echoes reasoning_content in-memory across thinking-mode tool loops.",
    ),
    "openrouter": ProviderPreset(
        id="openrouter",
        display_name="OpenRouter",
        kind="hosted",
        base_url="https://openrouter.ai/api/v1",
        default_api_key_env="OPENROUTER_API_KEY",
        notes="Optional attribution headers (HTTP-Referer, X-Title) via --header.",
    ),
    "xai": ProviderPreset(
        id="xai",
        display_name="xAI / Grok",
        kind="hosted",
        base_url="https://api.x.ai/v1",
        default_api_key_env="XAI_API_KEY",
        notes="Regional endpoints (e.g. https://us.api.x.ai/v1) supported via --base-url.",
    ),
    "groq": ProviderPreset(
        id="groq",
        display_name="Groq",
        kind="hosted",
        base_url="https://api.groq.com/openai/v1",
        default_api_key_env="GROQ_API_KEY",
        default_max_tokens_param="max_completion_tokens",
        notes="Uses max_completion_tokens by default; n=1.",
    ),
    "mistral": ProviderPreset(
        id="mistral",
        display_name="Mistral",
        kind="hosted",
        base_url="https://api.mistral.ai/v1",
        default_api_key_env="MISTRAL_API_KEY",
        notes="prompt_tokens + max_tokens must fit context window.",
    ),
    "together": ProviderPreset(
        id="together",
        display_name="Together AI",
        kind="hosted",
        base_url="https://api.together.xyz/v1",
        default_api_key_env="TOGETHER_API_KEY",
        notes="Echoes reasoning / reasoning_content in-memory across tool loops.",
    ),
    "fireworks": ProviderPreset(
        id="fireworks",
        display_name="Fireworks AI",
        kind="hosted",
        base_url="https://api.fireworks.ai/inference/v1",
        default_api_key_env="FIREWORKS_API_KEY",
        notes="Account-scoped model IDs (e.g. accounts/fireworks/models/...).",
    ),
    "azure": ProviderPreset(
        id="azure",
        display_name="Azure OpenAI (v1)",
        kind="hosted",
        base_url=None,
        default_api_key_env="AZURE_OPENAI_API_KEY",
        notes="Requires --base-url https://<resource>.openai.azure.com/openai/v1; "
        "legacy ?api-version= URLs are rejected.",
    ),
    "ollama": ProviderPreset(
        id="ollama",
        display_name="Ollama (local)",
        kind="local",
        base_url="http://127.0.0.1:11434/v1",
        default_api_key_env=None,
        notes="Loopback local server, no API key required by default.",
    ),
    "lmstudio": ProviderPreset(
        id="lmstudio",
        display_name="LM Studio (local)",
        kind="local",
        base_url="http://127.0.0.1:1234/v1",
        default_api_key_env=None,
        notes="--model must match the loaded model ID; no API key required by default.",
    ),
    "vllm": ProviderPreset(
        id="vllm",
        display_name="vLLM (local)",
        kind="local",
        base_url="http://127.0.0.1:8000/v1",
        default_api_key_env=None,
        notes="Echoes reasoning / reasoning_content in-memory; optional --api-key-env.",
    ),
    "llamacpp": ProviderPreset(
        id="llamacpp",
        display_name="llama.cpp server (local)",
        kind="local",
        base_url="http://127.0.0.1:8080/v1",
        default_api_key_env=None,
        notes="Use --jinja for modern tool-calling templates; optional --api-key-env.",
    ),
}


def list_provider_presets() -> tuple[ProviderPreset, ...]:
    """Return all verified provider presets in deterministic order."""

    return tuple(PROVIDER_PRESETS.values())


def get_provider_preset(provider_id: str) -> ProviderPreset:
    """Look up one preset or raise ``AdapterError('config_error', ...)``."""

    if not isinstance(provider_id, str) or not provider_id.strip():
        raise AdapterError("config_error", "provider_id must be a non-empty string")
    preset = PROVIDER_PRESETS.get(provider_id)
    if preset is None:
        available = ", ".join(PROVIDER_PRESETS)
        raise AdapterError(
            "config_error",
            f"unknown provider {provider_id!r}; available providers: {available}",
        )
    return preset


def parse_header_args(raw_headers: Sequence[str] | None) -> dict[str, str]:
    """Parse repeatable ``Name: Value`` CLI headers with strict validation."""

    if raw_headers is None:
        return {}
    parsed: dict[str, str] = {}
    seen_names: set[str] = set()
    for entry in raw_headers:
        if not isinstance(entry, str):
            raise AdapterError("config_error", "each --header must be a string")
        name, sep, value = entry.partition(":")
        if not sep:
            raise AdapterError(
                "config_error",
                "header must use the 'Name: Value' format",
            )
        if not name:
            raise AdapterError("config_error", "header name must not be empty")
        if any(ch.isspace() for ch in name):
            raise AdapterError(
                "config_error",
                "header name must not contain leading, trailing, or internal whitespace",
            )
        if not HEADER_NAME_RE.fullmatch(name):
            raise AdapterError(
                "config_error",
                f"header name {name!r} must be a valid RFC 9110 token",
            )
        lower_name = name.lower()
        if lower_name in FORBIDDEN_HEADERS:
            raise AdapterError(
                "config_error",
                f"header {name!r} is reserved and cannot be set via --header",
            )
        if lower_name in seen_names:
            raise AdapterError(
                "config_error",
                f"duplicate header {name!r} (header names are case-insensitive)",
            )
        if any((ord(ch) < 32 and ch != "\t") or ord(ch) == 127 for ch in value):
            raise AdapterError(
                "config_error",
                f"header {name!r} value must not contain control characters",
            )
        seen_names.add(lower_name)
        parsed[name] = value.strip(" \t")
    return parsed


def effective_api_key_env(
    provider_id: str | None,
    api_key_env: str | None,
    *,
    no_api_key: bool = False,
) -> str | None:
    """Resolve the effective API-key env var using CLI > preset precedence."""

    if no_api_key and api_key_env is not None:
        raise AdapterError(
            "config_error",
            "--api-key-env cannot be combined with --no-api-key",
        )
    if api_key_env is not None and is_voice_key_env(api_key_env):
        raise AdapterError(
            "config_error",
            f"{VOICE_API_KEY_ENV} is reserved for server-side voice synthesis and "
            "cannot be used as a chat api_key_env",
        )
    if no_api_key:
        return None
    if api_key_env is not None:
        return api_key_env
    if provider_id is not None:
        return get_provider_preset(provider_id).default_api_key_env
    return None


def resolve_adapter_config(
    *,
    provider_id: str | None = None,
    base_url: str | None = None,
    model_id: str,
    api_key_env: str | None = None,
    no_api_key: bool = False,
    auth_header: AuthHeaderStyle | None = None,
    max_tokens_param: MaxTokensParam | None = None,
    extra_headers: Mapping[str, str] | None = None,
    timeout_s: float = 30.0,
    max_wall_clock_s: float = 90.0,
    max_turns: int = 4,
    max_tool_calls: int = 6,
    max_request_bytes: int = 65_536,
    max_response_bytes: int = 131_072,
    max_output_tokens: int = 512,
    temperature: float | None = 0.0,
) -> AdapterConfig:
    """Resolve an ``AdapterConfig`` with CLI flag > preset default > adapter default."""

    preset: ProviderPreset | None = None
    if provider_id is not None:
        preset = get_provider_preset(provider_id)

    if base_url is not None:
        resolved_base_url = base_url
    elif preset is not None and preset.base_url is not None:
        resolved_base_url = preset.base_url
    elif preset is not None:
        raise AdapterError(
            "config_error",
            f"provider {preset.id!r} requires --base-url "
            "(for example https://<resource>.openai.azure.com/openai/v1)",
        )
    else:
        raise AdapterError(
            "config_error",
            "--base-url is required when --provider is not specified",
        )
    validate_base_url(resolved_base_url)

    resolved_api_key_env = effective_api_key_env(
        provider_id,
        api_key_env,
        no_api_key=no_api_key,
    )
    if auth_header is not None:
        resolved_auth_header = auth_header
    elif preset is not None:
        resolved_auth_header = preset.default_auth_header
    else:
        resolved_auth_header = "bearer"
    if not isinstance(resolved_auth_header, str) or resolved_auth_header not in {
        "bearer",
        "api-key",
        "x-api-key",
    }:
        raise AdapterError(
            "config_error",
            "auth_header must be 'bearer', 'api-key', or 'x-api-key'",
        )
    if max_tokens_param is not None:
        resolved_max_tokens_param = max_tokens_param
    elif preset is not None:
        resolved_max_tokens_param = preset.default_max_tokens_param
    else:
        resolved_max_tokens_param = "max_tokens"
    if not isinstance(resolved_max_tokens_param, str) or resolved_max_tokens_param not in {
        "max_tokens",
        "max_completion_tokens",
    }:
        raise AdapterError(
            "config_error",
            "max_tokens_param must be 'max_tokens' or 'max_completion_tokens'",
        )

    return AdapterConfig(
        base_url=resolved_base_url,
        model_id=model_id,
        provider_id=provider_id,
        api_key_env=resolved_api_key_env,
        extra_headers=dict(extra_headers) if extra_headers is not None else {},
        timeout_s=timeout_s,
        max_wall_clock_s=max_wall_clock_s,
        max_turns=max_turns,
        max_tool_calls=max_tool_calls,
        max_request_bytes=max_request_bytes,
        max_response_bytes=max_response_bytes,
        max_output_tokens=max_output_tokens,
        temperature=temperature,
        max_tokens_param=resolved_max_tokens_param,
        auth_header=resolved_auth_header,
    )
