/**
 * Browser mirror of `src/callbench/providers.py` (all 15 CB-202B presets plus
 * `"custom"`), and pure shell-safe CLI command builders.
 *
 * Security boundary: every builder accepts API key **environment variable
 * names** only (`api_key_env`). Raw secret values are rejected cleanly and are
 * never interpolated into a command preview.
 */

export type ProviderKind = "hosted" | "local";
export type ProviderPresetKind = ProviderKind | "custom";
export type MaxTokensParam = "max_tokens" | "max_completion_tokens";
export type AuthHeaderStyle = "bearer" | "api-key" | "x-api-key";
export type ShellKind = "powershell" | "bash";

export interface ProviderPreset {
  readonly id: string;
  readonly display_name: string;
  readonly kind: ProviderPresetKind;
  readonly base_url: string | null;
  readonly default_api_key_env: string | null;
  readonly default_max_tokens_param: MaxTokensParam;
  readonly default_auth_header: AuthHeaderStyle;
  readonly notes: string;
}

export const CUSTOM_PROVIDER_ID = "custom";

const CUSTOM_PROVIDER_PRESET: ProviderPreset = {
  id: CUSTOM_PROVIDER_ID,
  display_name: "Custom OpenAI-compatible endpoint",
  kind: "custom",
  base_url: null,
  default_api_key_env: null,
  default_max_tokens_param: "max_tokens",
  default_auth_header: "bearer",
  notes:
    "Any OpenAI-compatible base URL (https, or loopback http). Authenticated custom " +
    "endpoints require --allow-endpoint BASE_URL=API_KEY_ENV on callbench serve; " +
    "unauthenticated no_api_key requests are allowed without startup approval.",
};

/** All 15 CB-202B presets in Python registry order, plus `"custom"`. */
export const PROVIDER_PRESETS: ReadonlyArray<ProviderPreset> = [
  {
    id: "openai",
    display_name: "OpenAI",
    kind: "hosted",
    base_url: "https://api.openai.com/v1",
    default_api_key_env: "OPENAI_API_KEY",
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes:
      "Reasoning models (o1/o3/o4-mini): pass " +
      "--max-tokens-param max_completion_tokens --no-temperature.",
  },
  {
    id: "anthropic",
    display_name: "Anthropic (OpenAI compat)",
    kind: "hosted",
    base_url: "https://api.anthropic.com/v1",
    default_api_key_env: "ANTHROPIC_API_KEY",
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes:
      "Testing/evaluation compat layer; pass anthropic-workspace-id via --header if required.",
  },
  {
    id: "gemini",
    display_name: "Google Gemini (OpenAI compat)",
    kind: "hosted",
    base_url: "https://generativelanguage.googleapis.com/v1beta/openai",
    default_api_key_env: "GEMINI_API_KEY",
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes: 'Normalizes role: "model" and uses non-streaming tool_calls.',
  },
  {
    id: "deepseek",
    display_name: "DeepSeek",
    kind: "hosted",
    base_url: "https://api.deepseek.com/v1",
    default_api_key_env: "DEEPSEEK_API_KEY",
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes: "Echoes reasoning_content in-memory across thinking-mode tool loops.",
  },
  {
    id: "openrouter",
    display_name: "OpenRouter",
    kind: "hosted",
    base_url: "https://openrouter.ai/api/v1",
    default_api_key_env: "OPENROUTER_API_KEY",
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes: "Optional attribution headers (HTTP-Referer, X-Title) via --header.",
  },
  {
    id: "xai",
    display_name: "xAI / Grok",
    kind: "hosted",
    base_url: "https://api.x.ai/v1",
    default_api_key_env: "XAI_API_KEY",
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes: "Regional endpoints (e.g. https://us.api.x.ai/v1) supported via --base-url.",
  },
  {
    id: "groq",
    display_name: "Groq",
    kind: "hosted",
    base_url: "https://api.groq.com/openai/v1",
    default_api_key_env: "GROQ_API_KEY",
    default_max_tokens_param: "max_completion_tokens",
    default_auth_header: "bearer",
    notes: "Uses max_completion_tokens by default; n=1.",
  },
  {
    id: "mistral",
    display_name: "Mistral",
    kind: "hosted",
    base_url: "https://api.mistral.ai/v1",
    default_api_key_env: "MISTRAL_API_KEY",
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes: "prompt_tokens + max_tokens must fit context window.",
  },
  {
    id: "together",
    display_name: "Together AI",
    kind: "hosted",
    base_url: "https://api.together.xyz/v1",
    default_api_key_env: "TOGETHER_API_KEY",
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes: "Echoes reasoning / reasoning_content in-memory across tool loops.",
  },
  {
    id: "fireworks",
    display_name: "Fireworks AI",
    kind: "hosted",
    base_url: "https://api.fireworks.ai/inference/v1",
    default_api_key_env: "FIREWORKS_API_KEY",
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes: "Account-scoped model IDs (e.g. accounts/fireworks/models/...).",
  },
  {
    id: "azure",
    display_name: "Azure OpenAI (v1)",
    kind: "hosted",
    base_url: null,
    default_api_key_env: "AZURE_OPENAI_API_KEY",
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes:
      "Requires --base-url https://<resource>.openai.azure.com/openai/v1; " +
      "legacy ?api-version= URLs are rejected.",
  },
  {
    id: "ollama",
    display_name: "Ollama (local)",
    kind: "local",
    base_url: "http://127.0.0.1:11434/v1",
    default_api_key_env: null,
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes: "Loopback local server, no API key required by default.",
  },
  {
    id: "lmstudio",
    display_name: "LM Studio (local)",
    kind: "local",
    base_url: "http://127.0.0.1:1234/v1",
    default_api_key_env: null,
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes: "--model must match the loaded model ID; no API key required by default.",
  },
  {
    id: "vllm",
    display_name: "vLLM (local)",
    kind: "local",
    base_url: "http://127.0.0.1:8000/v1",
    default_api_key_env: null,
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes: "Echoes reasoning / reasoning_content in-memory; optional --api-key-env.",
  },
  {
    id: "llamacpp",
    display_name: "llama.cpp server (local)",
    kind: "local",
    base_url: "http://127.0.0.1:8080/v1",
    default_api_key_env: null,
    default_max_tokens_param: "max_tokens",
    default_auth_header: "bearer",
    notes: "Use --jinja for modern tool-calling templates; optional --api-key-env.",
  },
  CUSTOM_PROVIDER_PRESET,
];

export const PROVIDER_PRESETS_BY_ID: Readonly<Record<string, ProviderPreset>> = Object.fromEntries(
  PROVIDER_PRESETS.map((preset) => [preset.id, preset]),
);

export const HOSTED_PROVIDER_PRESETS: ReadonlyArray<ProviderPreset> = PROVIDER_PRESETS.filter(
  (preset) => preset.kind === "hosted",
);

export const LOCAL_PROVIDER_PRESETS: ReadonlyArray<ProviderPreset> = PROVIDER_PRESETS.filter(
  (preset) => preset.kind === "local",
);

export function getProviderPreset(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS_BY_ID[id];
}

/** One endpoint configuration shared by Live Agent Test and Connect Your Agent. */
export interface EndpointConfig {
  readonly providerId: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKeyEnv: string;
  readonly noApiKey: boolean;
}

export function defaultEndpointConfig(providerId = "openai"): EndpointConfig {
  const preset = getProviderPreset(providerId) ?? getProviderPreset("openai")!;
  return {
    providerId: preset.id,
    baseUrl: "",
    model: preset.id === "openai" ? "gpt-4o-mini" : "",
    apiKeyEnv: preset.default_api_key_env ?? "",
    noApiKey: preset.default_api_key_env === null,
  };
}

export const API_KEY_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const API_KEY_ENV_MAX_LENGTH = 128;

export type ApiKeyEnvValidation =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: string };

// Heuristic-only checks for common raw secret formats. These are NOT guaranteed
// secret detectors: they catch obvious pasted credentials while still accepting
// valid environment variable names such as SK_SERVICE_KEY.
const RAW_SECRET_PREFIX_PATTERNS: ReadonlyArray<RegExp> = [
  /^\s*(?:bearer|basic|token)\s+/i,
  /^(?:sk-|sk_live_|sk_test_|pk_live_|pk_test_|rk_live_|rk_test_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xoxb-|xoxp-)/i,
  /^AIza/i,
  /^AKIA/i,
  /^-----BEGIN/i,
];
const PURE_HEX_BLOB_PATTERN = /^(?:[A-Fa-f0-9]{16,}|[a-f0-9]{12,})$/;
const LONG_MIXED_ALNUM_PATTERN = /^(?=.*[A-Za-z])(?=.*[0-9])[A-Za-z0-9]+$/;

function looksLikeRawSecret(value: string): boolean {
  if (RAW_SECRET_PREFIX_PATTERNS.some((pattern) => pattern.test(value))) return true;
  if (PURE_HEX_BLOB_PATTERN.test(value)) return true;
  // Long mixed alphanumeric blobs with no underscores look like generated tokens.
  if (value.length >= 24 && !value.includes("_") && LONG_MIXED_ALNUM_PATTERN.test(value)) {
    return true;
  }
  return false;
}

/**
 * Validates an API-key **environment variable name** (never a raw key).
 *
 * Known secret prefixes (`sk-`, `sk_live_...`, `Bearer ...`, `AIza...`), pure
 * hex blobs, long mixed no-underscore alphanumeric strings, whitespace, `=` and
 * other secret-like values are rejected with an actionable message. These are
 * heuristic checks only, not guaranteed secret detection.
 */
export function validateApiKeyEnvName(raw: string): ApiKeyEnvValidation {
  if (typeof raw !== "string") {
    return { ok: false, error: "API key environment variable name must be a string." };
  }
  const value = raw.trim();
  if (!value) {
    return { ok: false, error: "Enter an environment variable name such as OPENAI_API_KEY." };
  }
  if (value.length > API_KEY_ENV_MAX_LENGTH) {
    return {
      ok: false,
      error: `API key environment variable name must be at most ${API_KEY_ENV_MAX_LENGTH} characters.`,
    };
  }
  if (looksLikeRawSecret(value) || /["'`\\\s=:]/.test(value)) {
    return {
      ok: false,
      error:
        "Pass an environment variable name such as OPENAI_API_KEY, never a raw API key or secret value (heuristic check only; never paste credentials here).",
    };
  }
  if (!API_KEY_ENV_PATTERN.test(value)) {
    return {
      ok: false,
      error:
        "API key environment variable must match ^[A-Za-z_][A-Za-z0-9_]*$ (letters, digits, underscores; cannot start with a digit).",
    };
  }
  return { ok: true, value };
}

/** Backwards-compatible alias for {@link validateApiKeyEnvName}. */
export const validateApiKeyEnv = validateApiKeyEnvName;

export function isValidApiKeyEnv(raw: string): boolean {
  return validateApiKeyEnvName(raw).ok;
}

export function assertValidApiKeyEnv(raw: string): string {
  const result = validateApiKeyEnvName(raw);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export type BaseUrlValidation =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: string };

/** Mirrors the server's `validate_base_url` safety rules for UI validation. */
export function validateBaseUrl(raw: string): BaseUrlValidation {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "Enter a base URL such as https://api.openai.com/v1." };
  }
  const value = raw.trim();
  if (/\s/.test(value) || /[\u0000-\u001f\u007f]/.test(value)) {
    return { ok: false, error: "Base URL must not contain whitespace or control characters." };
  }
  if (value.includes("\\")) {
    return { ok: false, error: "Base URL must not contain backslashes." };
  }
  if (value.includes("?")) {
    return { ok: false, error: "Base URL must not contain a query string." };
  }
  if (value.includes("#")) {
    return { ok: false, error: "Base URL must not contain a fragment." };
  }
  if (value.includes("=")) {
    return {
      ok: false,
      error:
        "Base URL must not contain '=' because --allow-endpoint uses BASE_URL=API_KEY_ENV without escaping.",
    };
  }
  // Match Python's raw urlsplit behavior explicitly instead of relying on the
  // browser URL parser, which is more lenient about malformed authority syntax.
  if (!/^https?:\/\//i.test(value)) {
    return { ok: false, error: "Base URL must start with http:// or https:// followed by a host." };
  }
  const authorityMatch = /^https?:\/\/([^/?#]*)/i.exec(value);
  const authority = authorityMatch?.[1] ?? "";
  if (!authority) {
    return { ok: false, error: "Base URL must include a host." };
  }
  if (authority.includes("@")) {
    return { ok: false, error: "Base URL must not contain embedded credentials." };
  }
  if (/^https?:\/\/[^/?#]+:(?:\/|$)/i.test(value) || authority.endsWith(":")) {
    return { ok: false, error: "Base URL must not have an empty port." };
  }
  let rawHost = "";
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx === -1) {
      return { ok: false, error: "Base URL IPv6 host is missing a closing bracket." };
    }
    rawHost = authority.slice(0, closeIdx + 1).toLowerCase();
    const afterBracket = authority.slice(closeIdx + 1);
    if (afterBracket && !/^:\d+$/.test(afterBracket)) {
      return { ok: false, error: "Base URL port must be numeric." };
    }
  } else {
    const colonIdx = authority.indexOf(":");
    rawHost = (colonIdx === -1 ? authority : authority.slice(0, colonIdx)).toLowerCase();
    if (colonIdx !== -1 && !/^\d+$/.test(authority.slice(colonIdx + 1))) {
      return { ok: false, error: "Base URL port must be numeric." };
    }
  }
  if (!rawHost) {
    return { ok: false, error: "Base URL must include a host." };
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: "Base URL is not a valid URL." };
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    return { ok: false, error: "Base URL must use https or loopback http." };
  }
  if (parsed.username || parsed.password || parsed.href.includes("@")) {
    return { ok: false, error: "Base URL must not contain embedded credentials." };
  }
  if (parsed.search) {
    return { ok: false, error: "Base URL must not contain a query string." };
  }
  if (parsed.hash) {
    return { ok: false, error: "Base URL must not contain a fragment." };
  }
  if (!parsed.hostname) {
    return { ok: false, error: "Base URL must include a host." };
  }
  const rawLoopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
  const hostname = parsed.hostname.toLowerCase();
  if (scheme === "http" && (!rawLoopbackHosts.has(rawHost) || !LOOPBACK_HOSTS.has(hostname))) {
    return {
      ok: false,
      error: "Plain http base URL is allowed only for loopback hosts localhost, 127.0.0.1 or ::1.",
    };
  }
  if (parsed.port) {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: "Base URL port must be between 1 and 65535." };
    }
  }
  return { ok: true, value };
}

export function resolvePresetBaseUrl(
  providerId: string,
  baseUrlOverride?: string | null,
): string | null {
  const override = baseUrlOverride?.trim();
  if (override) return override;
  return getProviderPreset(providerId)?.base_url ?? null;
}

export interface EndpointValidationResult {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
  readonly providerId: string;
  readonly effectiveBaseUrl: string | null;
  readonly apiKeyEnv: string | null;
  readonly model: string;
}

/**
 * Validates an endpoint configuration for `callbench serve`, `run-live`, and
 * the browser's Live Agent Test live-endpoint mode.
 */
export function validateEndpointConfig(config: EndpointConfig): EndpointValidationResult {
  const errors: string[] = [];
  const preset = getProviderPreset(config.providerId);
  if (!preset) {
    errors.push(`Unknown provider preset "${config.providerId}".`);
  }
  const model = config.model.trim();
  if (!model) {
    errors.push("Model ID is required for live endpoint requests.");
  } else if (/[\u0000-\u001f\u007f]/.test(model)) {
    errors.push("Model ID must not contain control characters.");
  }

  let effectiveBaseUrl: string | null = null;
  const override = config.baseUrl.trim();
  if (preset && preset.id !== CUSTOM_PROVIDER_ID && preset.base_url) {
    effectiveBaseUrl = preset.base_url;
  }
  if (override) {
    const urlResult = validateBaseUrl(override);
    if (!urlResult.ok) {
      errors.push(urlResult.error);
    } else {
      effectiveBaseUrl = urlResult.value;
    }
  } else if (preset && (preset.id === CUSTOM_PROVIDER_ID || preset.base_url === null)) {
    errors.push(
      preset.id === "azure"
        ? "Azure OpenAI requires a Base URL: https://<resource>.openai.azure.com/openai/v1."
        : "A Base URL is required for a custom OpenAI-compatible endpoint.",
    );
  }

  let apiKeyEnv: string | null = null;
  if (config.noApiKey) {
    // No API key is sent explicitly; any leftover env-var text in the form is ignored.
    apiKeyEnv = null;
  } else {
    const envCandidate =
      config.apiKeyEnv.trim() || (preset?.default_api_key_env ?? "");
    if (envCandidate) {
      const envResult = validateApiKeyEnv(envCandidate);
      if (!envResult.ok) {
        errors.push(envResult.error);
      } else {
        apiKeyEnv = envResult.value;
      }
    } else if (preset && preset.kind !== "local") {
      errors.push(
        "Enter an API key environment variable name (for example OPENAI_API_KEY) or enable No API key.",
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    providerId: preset?.id ?? config.providerId,
    effectiveBaseUrl,
    apiKeyEnv,
    model,
  };
}

export interface ShellCommands {
  readonly powershell: string;
  readonly bash: string;
}

/** Quotes one argument for PowerShell 5.1+ (all single-quote forms doubled). */
export function quotePowerShellArg(value: string): string {
  if (typeof value !== "string") {
    throw new Error("PowerShell argument must be a string.");
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("PowerShell argument must not contain control characters or newlines.");
  }
  // PowerShell 5.1 treats straight and curly single quotes as equivalent
  // terminators; double every form so the argument round-trips verbatim.
  return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, (ch) => ch + ch)}'`;
}

/** Quotes one argument for POSIX Bash (single quotes; `'` -> `'\''`). */
export function quoteBashArg(value: string): string {
  if (typeof value !== "string") {
    throw new Error("Bash argument must be a string.");
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("Bash argument must not contain control characters or newlines.");
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function quoteShellArg(value: string, shell: ShellKind): string {
  return shell === "powershell" ? quotePowerShellArg(value) : quoteBashArg(value);
}

function ensureShellSafeArg(value: string, label: string): string {
  if (typeof value !== "string" || !value.length) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${label} must not contain control characters or newlines.`);
  }
  return value;
}

function renderCommand(args: ReadonlyArray<string>): ShellCommands {
  const [executable, ...rest] = args;
  if (!executable) throw new Error("Command executable is required.");
  const safeExecutable = ensureShellSafeArg(executable, "Executable");
  const render = (shell: ShellKind) =>
    [
      safeExecutable,
      ...rest.map((arg, index) =>
        quoteShellArg(ensureShellSafeArg(arg, `Argument ${index + 1}`), shell),
      ),
    ].join(" ");
  return { powershell: render("powershell"), bash: render("bash") };
}

const FORBIDDEN_SECRET_KEYS = new Set([
  "api_key",
  "apikey",
  "token",
  "secret",
  "authorization",
  "x_api_key",
  "x-api-key",
  "api-key",
]);

function assertNoRawSecretFields(options: object, commandName: string): void {
  for (const [key, value] of Object.entries(options)) {
    const normalized = key.trim().toLowerCase().replace(/-/g, "_");
    if (normalized === "api_key_env" || normalized === "apikeyenv" || normalized === "no_api_key" || normalized === "noapikey") {
      continue;
    }
    if (
      value !== undefined &&
      value !== null &&
      value !== "" &&
      (FORBIDDEN_SECRET_KEYS.has(normalized) ||
        normalized.endsWith("_token") ||
        normalized.endsWith("_secret") ||
        normalized.endsWith("_api_key"))
    ) {
      throw new Error(
        `${commandName} accepts only an environment variable NAME (apiKeyEnv), never raw secret fields.`,
      );
    }
  }
}

export interface AllowEndpointInput {
  readonly baseUrl: string;
  readonly apiKeyEnv: string;
}

export interface ServeCommandOptions {
  readonly host?: string;
  readonly port?: number;
  readonly allowEndpoints?: ReadonlyArray<AllowEndpointInput>;
}

const SERVE_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/** `callbench serve --host 127.0.0.1 --port 8765 [--allow-endpoint BASE=ENV ...]`. */
export function buildServeCommand(options: ServeCommandOptions = {}): ShellCommands {
  assertNoRawSecretFields(options, "buildServeCommand");
  const hostRaw = (options.host ?? "127.0.0.1").trim().toLowerCase();
  const host = hostRaw.startsWith("[") && hostRaw.endsWith("]") ? hostRaw.slice(1, -1) : hostRaw;
  if (!SERVE_LOOPBACK_HOSTS.has(host)) {
    throw new Error("Serve host must be a loopback address: 127.0.0.1, localhost, or ::1.");
  }
  const port = options.port ?? 8765;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Serve port must be an integer between 1 and 65535.");
  }
  const args: string[] = ["serve", "--host", host, "--port", String(port)];
  const seen = new Set<string>();
  for (const entry of options.allowEndpoints ?? []) {
    if (!entry || typeof entry !== "object") {
      throw new Error("allowEndpoints entries must be { baseUrl, apiKeyEnv } objects.");
    }
    const urlResult = validateBaseUrl(entry.baseUrl);
    if (!urlResult.ok) {
      throw new Error(`Approved endpoint base URL is invalid: ${urlResult.error}`);
    }
    const env = assertValidApiKeyEnv(entry.apiKeyEnv);
    const pair = `${urlResult.value}=${env}`;
    if (!seen.has(pair)) {
      seen.add(pair);
      args.push("--allow-endpoint", pair);
    }
  }
  return renderCommand(["callbench", ...args]);
}

export interface ApproveEndpointCommandOptions {
  readonly baseUrl: string;
  readonly apiKeyEnv: string;
  readonly host?: string;
  readonly port?: number;
}

/**
 * Shared, validated `callbench serve --allow-endpoint BASE_URL=API_KEY_ENV`
 * recovery commands used by both the Connect guide and the 403 approval UI.
 */
export function buildApproveEndpointCommands(
  options: ApproveEndpointCommandOptions,
): ShellCommands {
  if (!options || typeof options !== "object") {
    throw new Error("Approval endpoint options are required.");
  }
  return buildServeCommand({
    host: options.host ?? "127.0.0.1",
    port: options.port ?? 8765,
    allowEndpoints: [{ baseUrl: options.baseUrl, apiKeyEnv: options.apiKeyEnv }],
  });
}

export interface RunLiveCommandOptions {
  readonly provider?: string | null;
  readonly baseUrl?: string | null;
  readonly model: string;
  readonly apiKeyEnv?: string | null;
  readonly noApiKey?: boolean;
  readonly output?: string | null;
  readonly caseId?: "slot-lost" | "lost-response" | "all";
  readonly buildId?: string | null;
  readonly sourceSha?: string | null;
}

/** `callbench run-live --output ... [--provider ...] [--base-url ...] --model ... ...`. */
export function buildRunLiveCommand(options: RunLiveCommandOptions): ShellCommands {
  assertNoRawSecretFields(options, "buildRunLiveCommand");
  const presetId = options.provider?.trim() || null;
  const preset = presetId && presetId !== CUSTOM_PROVIDER_ID ? getProviderPreset(presetId) : null;
  if (presetId && presetId !== CUSTOM_PROVIDER_ID && !preset) {
    throw new Error(`Unknown provider preset "${presetId}".`);
  }
  const output = (options.output ?? "artifacts/live").trim();
  ensureShellSafeArg(output, "Output directory");
  const validation = validateEndpointConfig({
    providerId: presetId ?? CUSTOM_PROVIDER_ID,
    baseUrl: options.baseUrl ?? "",
    model: options.model,
    apiKeyEnv: options.apiKeyEnv ?? "",
    noApiKey: options.noApiKey === true,
  });
  if (!validation.ok) {
    throw new Error(validation.errors.join(" "));
  }
  const args: string[] = ["run-live", "--output", output];
  if (preset) args.push("--provider", preset.id);
  if (options.baseUrl?.trim()) args.push("--base-url", options.baseUrl.trim());
  args.push("--model", validation.model);
  if (validation.apiKeyEnv) {
    args.push("--api-key-env", validation.apiKeyEnv);
  } else if (options.noApiKey) {
    args.push("--no-api-key");
  }
  if (options.caseId) args.push("--case", options.caseId);
  if (options.buildId?.trim()) args.push("--build-id", options.buildId.trim());
  if (options.sourceSha?.trim()) args.push("--source-sha", options.sourceSha.trim());
  return renderCommand(["callbench", ...args]);
}

export interface ReplayCommandOptions {
  readonly input: string;
  readonly output: string;
  readonly sourceSha?: string | null;
}

/** `callbench replay --input <dir> --output <dir>`. */
export function buildReplayCommand(options: ReplayCommandOptions): ShellCommands {
  assertNoRawSecretFields(options, "buildReplayCommand");
  const input = options.input.trim();
  const output = options.output.trim();
  ensureShellSafeArg(input, "Replay input directory");
  ensureShellSafeArg(output, "Replay output directory");
  const args = ["replay", "--input", input, "--output", output];
  if (options.sourceSha?.trim()) args.push("--source-sha", options.sourceSha.trim());
  return renderCommand(["callbench", ...args]);
}

/** `callbench providers [--json]` preview for onboarding. */
export function buildProvidersCommand(options: { json?: boolean } = {}): ShellCommands {
  assertNoRawSecretFields(options, "buildProvidersCommand");
  const args = ["providers", ...(options.json ? ["--json"] : [])];
  return renderCommand(["callbench", ...args]);
}
