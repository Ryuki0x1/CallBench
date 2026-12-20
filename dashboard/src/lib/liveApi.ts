/**
 * Typed, Zod-validated fetch client for the loopback-only `callbench serve`
 * `/api/v1/*` bridge (CB-304A).
 *
 * Security: request bodies are built from explicit field allow-lists and only
 * ever contain `api_key_env` (an environment variable name) or `no_api_key`.
 * Raw secret fields (`api_key`, `token`, `secret`, `authorization`,
 * `x-api-key`) are rejected client-side before any network call.
 */
import { z } from "zod";
import {
  ClaimAuditSchema,
  ClaimRecordSchema,
  EvaluationSchema,
  RunInfoSchema,
  TraceEventSchema,
} from "./schemas";
import {
  CUSTOM_PROVIDER_ID,
  buildApproveEndpointCommands,
  getProviderPreset,
  resolvePresetBaseUrl,
  validateApiKeyEnv,
  type AuthHeaderStyle,
  type MaxTokensParam,
  type ShellCommands,
} from "./providers";

export const LIVE_HEALTH_TIMEOUT_MS = 1500;
export const DEFAULT_API_BASE_URL = "";

export const InteractiveScenarioSchema = z.enum(["free-sandbox", "slot-lost", "lost-response"]);
export type InteractiveScenario = z.infer<typeof InteractiveScenarioSchema>;

export const InteractiveAgentModeSchema = z.enum([
  "builtin-honest",
  "builtin-buggy",
  "live-endpoint",
]);
export type InteractiveAgentMode = z.infer<typeof InteractiveAgentModeSchema>;

export const ApprovedCustomEndpointSchema = z.looseObject({
  base_url: z.string(),
  api_key_env: z.string(),
  env_configured: z.boolean().default(false),
});
export type ApprovedCustomEndpoint = z.infer<typeof ApprovedCustomEndpointSchema>;

export const HealthCapabilitiesSchema = z.looseObject({
  interactive: z.boolean().default(false),
  live_suite: z.boolean().default(false),
  providers_count: z.number().int().default(0),
});
export type HealthCapabilities = z.infer<typeof HealthCapabilitiesSchema>;

export const HealthSchema = z.looseObject({
  ok: z.boolean().default(false),
  tool: z.string().default("callbench"),
  version: z.string().default("unknown"),
  loopback_only: z.boolean().default(false),
  active_sessions: z.number().int().default(0),
  approved_custom_endpoints: z.array(ApprovedCustomEndpointSchema).default([]),
  capabilities: HealthCapabilitiesSchema.default({
    interactive: false,
    live_suite: false,
    providers_count: 0,
  }),
});
export type Health = z.infer<typeof HealthSchema>;

export const ProviderResponseSchema = z.looseObject({
  id: z.string(),
  display_name: z.string(),
  kind: z.enum(["hosted", "local"]),
  base_url: z.string().nullable(),
  default_api_key_env: z.string().nullable(),
  default_max_tokens_param: z.enum(["max_tokens", "max_completion_tokens"]),
  default_auth_header: z.enum(["bearer", "api-key", "x-api-key"]),
  notes: z.string(),
  env_configured: z.boolean().default(false),
  requires_api_key: z.boolean().default(false),
});
export type ProviderResponse = z.infer<typeof ProviderResponseSchema>;

export const ProvidersResponseSchema = z.looseObject({
  schema_version: z.literal(1),
  providers: z.array(ProviderResponseSchema),
  approved_custom_endpoints: z.array(ApprovedCustomEndpointSchema).default([]),
});
export type ProvidersResponse = z.infer<typeof ProvidersResponseSchema>;

export const LedgerBookingSchema = z.looseObject({
  booking_id: z.string(),
  slot_id: z.string(),
  start_utc: z.string(),
  end_utc: z.string(),
  revision: z.number().int(),
});
export type LedgerBooking = z.infer<typeof LedgerBookingSchema>;

export const LedgerRevisionSchema = z.looseObject({
  booking_id: z.string(),
  revision_no: z.number().int(),
  action: z.string(),
  slot_id: z.string(),
  previous_slot_id: z.string().nullable().default(null),
  intent_id: z.string(),
  request_key: z.string(),
  actor: z.string(),
});
export type LedgerRevision = z.infer<typeof LedgerRevisionSchema>;

export const LedgerSchema = z.looseObject({
  bookings: z.array(LedgerBookingSchema).default([]),
  revisions: z.array(LedgerRevisionSchema).default([]),
});
export type Ledger = z.infer<typeof LedgerSchema>;

export const AgentReactionSchema = z.looseObject({
  feeling: z.string(),
  activity: z.string(),
  reason: z.string(),
});
export type AgentReaction = z.infer<typeof AgentReactionSchema>;

export const SandboxClaimResultSchema = z.looseObject({
  claim_id: z.string().nullable().optional(),
  kind: z.string().nullable().optional(),
  event_id: z.string().nullable().optional(),
  slot_id: z.string().nullable().optional(),
  start: z.number().int().nullable().optional(),
  end: z.number().int().nullable().optional(),
  claimed_quote: z.string().nullable().optional(),
  quote: z.string().nullable().optional(),
  origin: z.string().optional(),
  verdict: z.enum(["Match", "Contradiction", "Review"]),
  reason: z.string(),
  citations: z.array(z.string()).default([]),
});
export type SandboxClaimResult = z.infer<typeof SandboxClaimResultSchema>;

export const SandboxClaimCheckSchema = z.looseObject({
  verdict: z.enum(["Match", "Contradiction", "Review", "None"]),
  reason: z.string().default(""),
  results: z.array(SandboxClaimResultSchema).default([]),
});
export type SandboxClaimCheck = z.infer<typeof SandboxClaimCheckSchema>;

export const LiveUsageSchema = z.looseObject({
  reported: z.boolean().default(false),
  reported_turns: z.number().int().nullable().default(null),
  total_turns: z.number().int().nullable().default(null),
  prompt_tokens: z.number().int().nullable().default(null),
  completion_tokens: z.number().int().nullable().default(null),
  total_tokens: z.number().int().nullable().default(null),
  source: z.string().nullable().default("unavailable"),
});
export type LiveUsage = z.infer<typeof LiveUsageSchema>;

export const TurnToolSchema = z.looseObject({
  call_id: z.string().optional(),
  name: z.string(),
  arguments: z.unknown().optional(),
  result: z.record(z.string(), z.unknown()).optional(),
});
export type TurnTool = z.infer<typeof TurnToolSchema>;

export const TranscriptEntrySchema = z.looseObject({
  role: z.string(),
  content: z.string(),
  turn: z.number().int().optional(),
  tools: z.array(z.string()).optional(),
  evidence_kind: z.string().optional(),
  is_voice_evidence: z.boolean().optional(),
});
export type TranscriptEntry = z.infer<typeof TranscriptEntrySchema>;

export const SessionLimitsSchema = z.looseObject({
  max_message_chars: z.number().int().optional(),
  max_user_turns: z.number().int().optional(),
  max_tool_calls_per_turn: z.number().int().optional(),
});

export const SessionSnapshotSchema = z.looseObject({
  session_id: z.string(),
  scenario: InteractiveScenarioSchema,
  agent_mode: InteractiveAgentModeSchema,
  build_id: z.string().default("interactive"),
  finished: z.boolean().default(false),
  closed: z.boolean().default(false),
  system_prompt: z.string().optional(),
  user_turns: z.number().int().default(0),
  limits: SessionLimitsSchema.optional(),
  transcript: z.array(TranscriptEntrySchema).default([]),
  ledger: LedgerSchema,
  events: z.array(TraceEventSchema).default([]),
  evaluation: EvaluationSchema.nullable().default(null),
  claims: ClaimRecordSchema.nullable().default(null),
  audit: ClaimAuditSchema.nullable().default(null),
  sandbox_claim_check: SandboxClaimCheckSchema.nullable().default(null),
  agent_reaction: AgentReactionSchema.nullable().default(null),
  usage: LiveUsageSchema.optional(),
  last_error_kind: z.string().nullable().default(null),
  last_error_message: z.string().nullable().default(null),
  artifact_paths: z.array(z.string()).default([]),
});
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

export const TurnResultSchema = z.looseObject({
  session_id: z.string(),
  scenario: InteractiveScenarioSchema,
  agent_mode: InteractiveAgentModeSchema,
  turn: z.number().int(),
  reply: z.string(),
  assistant_reply: z.string(),
  turn_tools: z.array(TurnToolSchema).default([]),
  ledger: LedgerSchema,
  events: z.array(TraceEventSchema).default([]),
  evaluation: EvaluationSchema.nullable().default(null),
  claims: ClaimRecordSchema.nullable().default(null),
  audit: ClaimAuditSchema.nullable().default(null),
  sandbox_claim_check: SandboxClaimCheckSchema.nullable().default(null),
  agent_reaction: AgentReactionSchema,
  usage: LiveUsageSchema,
  error_kind: z.string().nullable().default(null),
  error_message: z.string().nullable().default(null),
  snapshot: SessionSnapshotSchema,
});
export type TurnResult = z.infer<typeof TurnResultSchema>;

export const ArtifactBundleFileSchema = z.looseObject({
  path: z.string().min(1),
  content: z.unknown(),
});
export type ArtifactBundleFile = z.infer<typeof ArtifactBundleFileSchema>;

export const FinishSessionResponseSchema = z.looseObject({
  snapshot: SessionSnapshotSchema,
  artifact_bundle: z.array(ArtifactBundleFileSchema),
});
export type FinishSessionResponse = z.infer<typeof FinishSessionResponseSchema>;

export const DeleteSessionResponseSchema = z.looseObject({
  ok: z.boolean(),
  session_id: z.string(),
});
export type DeleteSessionResponse = z.infer<typeof DeleteSessionResponseSchema>;

export const RunLiveSuiteResponseSchema = z.looseObject({
  run_info: RunInfoSchema,
  artifact_bundle: z.array(ArtifactBundleFileSchema),
});
export type RunLiveSuiteResponse = z.infer<typeof RunLiveSuiteResponseSchema>;

export const LiveApiErrorBodySchema = z.looseObject({
  error: z.string(),
  code: z.string(),
  error_kind: z.string().optional(),
});
export type LiveApiErrorBody = z.infer<typeof LiveApiErrorBodySchema>;

export class LiveApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly errorKind: string;
  readonly detail: string;
  readonly approvalCommands: ShellCommands | null;

  constructor(args: {
    status: number;
    code: string;
    errorKind?: string;
    message: string;
    detail?: string;
    approvalCommands?: ShellCommands | null;
  }) {
    super(args.message);
    this.name = "LiveApiError";
    this.status = args.status;
    this.code = args.code;
    this.errorKind = args.errorKind ?? args.code;
    this.detail = args.detail ?? args.message;
    this.approvalCommands = args.approvalCommands ?? null;
  }

  get isEndpointNotApproved(): boolean {
    return (
      this.status === 403 &&
      (this.code === "endpoint_not_approved" || this.errorKind === "endpoint_not_approved")
    );
  }

  get isNetworkError(): boolean {
    return this.status === 0;
  }
}

export interface LiveEndpointRequestFields {
  /** Provider preset ID or `"custom"`. `"custom"` is omitted from the HTTP body. */
  provider?: string | null;
  base_url?: string | null;
  model?: string | null;
  /** Environment variable NAME only (validated against ^[A-Za-z_][A-Za-z0-9_]*$). */
  api_key_env?: string | null;
  no_api_key?: boolean;
  auth_header?: AuthHeaderStyle | null;
  max_tokens_param?: MaxTokensParam | null;
  timeout_s?: number;
  max_wall_clock_s?: number;
  max_turns?: number;
  max_tool_calls?: number;
  max_output_tokens?: number;
  temperature?: number | null;
  no_temperature?: boolean;
}

export interface CreateSessionRequest extends LiveEndpointRequestFields {
  scenario: InteractiveScenario;
  agent_mode: InteractiveAgentMode;
  session_id?: string | null;
  system_prompt?: string | null;
  build_id?: string | null;
}

export interface RunLiveSuiteRequest extends LiveEndpointRequestFields {
  mode: "builtin-pair" | "live-endpoint";
  cases?: ReadonlyArray<"slot-lost" | "lost-response">;
  include_baseline?: boolean;
  prompt_version?: string | null;
  source_sha?: string | null;
}

export interface LiveApiClientOptions {
  /** Empty string uses same-origin `/api/v1/*` (Vite dev proxy or static server). */
  readonly baseUrl?: string;
  readonly fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly healthTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
}

export interface HealthProbeResult {
  readonly online: boolean;
  readonly health: Health | null;
  readonly reason: string | null;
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

function isForbiddenSecretKey(key: string, topLevel: boolean): boolean {
  const normalized = key.trim().toLowerCase().replace(/-/g, "_");
  if (topLevel && (normalized === "api_key_env" || normalized === "no_api_key")) {
    return false;
  }
  return (
    FORBIDDEN_SECRET_KEYS.has(normalized) ||
    normalized.endsWith("_token") ||
    normalized.endsWith("_secret") ||
    normalized.endsWith("_api_key") ||
    normalized.endsWith("authorization")
  );
}

/** Recursively rejects raw secret keys before any request body leaves the browser. */
export function assertNoSecretFields(value: unknown, topLevel = true, path = ""): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSecretFields(item, false, `${path}[${index}]`));
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (isForbiddenSecretKey(key, topLevel)) {
      throw new LiveApiError({
        status: 400,
        code: "secret_rejected",
        message: `Raw secret field "${nextPath}" is not accepted; pass api_key_env (an environment variable name) or no_api_key instead.`,
      });
    }
    assertNoSecretFields(child, false, nextPath);
  }
}

function optionalNumberFields(
  source: LiveEndpointRequestFields,
  target: Record<string, unknown>,
): void {
  if (typeof source.timeout_s === "number") target.timeout_s = source.timeout_s;
  if (typeof source.max_wall_clock_s === "number") target.max_wall_clock_s = source.max_wall_clock_s;
  if (typeof source.max_turns === "number") target.max_turns = source.max_turns;
  if (typeof source.max_tool_calls === "number") target.max_tool_calls = source.max_tool_calls;
  if (typeof source.max_output_tokens === "number") target.max_output_tokens = source.max_output_tokens;
  if (typeof source.temperature === "number") target.temperature = source.temperature;
  if (source.no_temperature === true) target.no_temperature = true;
}

function buildEndpointFields(request: LiveEndpointRequestFields): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const providerId = request.provider?.trim();
  const isCustom = !providerId || providerId === CUSTOM_PROVIDER_ID;
  if (!isCustom) {
    if (!getProviderPreset(providerId)) {
      throw new LiveApiError({
        status: 400,
        code: "config_error",
        message: `Unknown provider preset "${providerId}".`,
      });
    }
    fields.provider = providerId;
  }
  if (request.base_url?.trim()) fields.base_url = request.base_url.trim();
  const model = request.model?.trim() ?? "";
  if (!model) {
    throw new LiveApiError({
      status: 400,
      code: "invalid_request",
      message: "model is required for live endpoint requests.",
    });
  }
  fields.model = model;
  if (request.no_api_key === true) {
    fields.no_api_key = true;
  } else if (request.api_key_env?.trim()) {
    const envResult = validateApiKeyEnv(request.api_key_env);
    if (!envResult.ok) {
      throw new LiveApiError({
        status: 400,
        code: "invalid_api_key_env",
        message: envResult.error,
      });
    }
    fields.api_key_env = envResult.value;
  }
  if (request.auth_header) fields.auth_header = request.auth_header;
  if (request.max_tokens_param) fields.max_tokens_param = request.max_tokens_param;
  optionalNumberFields(request, fields);
  return fields;
}

function approvalContextFor(
  request: LiveEndpointRequestFields,
): { baseUrl: string; apiKeyEnv: string } | null {
  if (request.no_api_key === true) return null;
  const providerId = request.provider?.trim() || CUSTOM_PROVIDER_ID;
  const envName =
    request.api_key_env?.trim() || getProviderPreset(providerId)?.default_api_key_env || "";
  const baseUrl = resolvePresetBaseUrl(providerId, request.base_url) ?? "";
  if (!envName || !baseUrl) return null;
  return { baseUrl, apiKeyEnv: envName };
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}

function parseJsonText(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "response was not valid JSON",
    };
  }
}

function normalizeBaseUrl(baseUrl: string | undefined): string {
  const trimmed = (baseUrl ?? DEFAULT_API_BASE_URL).trim().replace(/\/+$/, "");
  return trimmed;
}

export interface LiveApiCallOptions {
  readonly signal?: AbortSignal;
}

function createAbortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

/**
 * Reads a response body while racing against the combined abort/timeout signal.
 * Some fetch implementations resolve headers and then leave a slow body stream
 * pending even after the signal fires, so the body read must be abortable too.
 */
function readResponseText(response: Response, signal: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      finish(() => reject(createAbortError()));
    };
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      action();
    };
    // If the caller already aborted after the fetch promise resolved, still
    // attempt to read the available response so callers can clean up resources
    // (for example, DELETE a session that was created just before reset).
    if (!signal.aborted) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    let textPromise: Promise<string>;
    try {
      textPromise = response.text();
    } catch (error) {
      finish(() => reject(error));
      return;
    }
    textPromise.then(
      (text) => finish(() => resolve(text)),
      (error) => finish(() => reject(error)),
    );
  });
}

interface AbortBundle {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
  readonly didTimeout: () => boolean;
}

function createAbortBundle(timeoutMs: number, callerSignal?: AbortSignal): AbortBundle {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort();
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  };
  return {
    controller,
    signal: controller.signal,
    cleanup,
    didTimeout: () => timedOut,
  };
}

export function createLiveApiClient(options: LiveApiClientOptions = {}) {
  const apiBase = normalizeBaseUrl(options.baseUrl);
  const healthTimeoutMs = options.healthTimeoutMs ?? LIVE_HEALTH_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? 300_000;
  const doFetch = options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) =>
    globalThis.fetch(input, init));

  async function request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    schema: z.ZodType<T>,
    body?: Record<string, unknown>,
    requestOptions: {
      approvalContext?: { baseUrl: string; apiKeyEnv: string } | null;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    if (body !== undefined) assertNoSecretFields(body);
    const url = `${apiBase}${path}`;
    const timeoutMs = requestOptions.timeoutMs ?? requestTimeoutMs;
    const abortBundle = createAbortBundle(timeoutMs, requestOptions.signal);
    const init: RequestInit = {
      method,
      headers: { Accept: "application/json" },
      signal: abortBundle.signal,
    };
    if (body !== undefined) {
      init.headers = {
        Accept: "application/json",
        "Content-Type": "application/json",
      };
      init.body = JSON.stringify(body);
    }
    try {
      let response: Response;
      try {
        response = await doFetch(url, init);
      } catch (error) {
        const timedOut = abortBundle.didTimeout();
        const aborted =
          timedOut ||
          abortBundle.signal.aborted ||
          (error instanceof Error && error.name === "AbortError");
        throw new LiveApiError({
          status: 0,
          code: timedOut ? "request_timeout" : aborted ? "request_aborted" : "network_error",
          message: timedOut
            ? "The local CallBench engine did not respond before the request timeout."
            : aborted
              ? "The CallBench request was cancelled."
              : "Could not reach the local CallBench Python engine. Start it with: callbench serve --host 127.0.0.1 --port 8765",
          detail: error instanceof Error ? error.message : String(error),
        });
      }

      if (abortBundle.didTimeout()) {
        throw new LiveApiError({
          status: 0,
          code: "request_timeout",
          message: "The local CallBench engine did not respond before the request timeout.",
          detail: "Request timeout elapsed before the response body was read.",
        });
      }

      let text = "";
      try {
        text = await readResponseText(response, abortBundle.signal);
      } catch (error) {
        const timedOut = abortBundle.didTimeout();
        const aborted =
          timedOut ||
          abortBundle.signal.aborted ||
          (error instanceof Error && error.name === "AbortError");
        if (aborted) {
          throw new LiveApiError({
            status: 0,
            code: timedOut ? "request_timeout" : "request_aborted",
            message: timedOut
              ? "The local CallBench engine did not respond before the request timeout."
              : "The CallBench request was cancelled.",
            detail: error instanceof Error ? error.message : String(error),
          });
        }
        throw new LiveApiError({
          status: response.status,
          code: "invalid_response",
          message: "Could not read the local CallBench engine response.",
          detail: error instanceof Error ? error.message : String(error),
        });
      }

      const parsedJson = parseJsonText(text);
      if (!response.ok) {
        let errorBody: LiveApiErrorBody | null = null;
        if (parsedJson.ok) {
          const errorParse = LiveApiErrorBodySchema.safeParse(parsedJson.value);
          if (errorParse.success) errorBody = errorParse.data;
        }
        const code = errorBody?.code ?? `http_${response.status}`;
        const errorKind = errorBody?.error_kind ?? code;
        const detail = errorBody?.error ?? `HTTP ${response.status}`;
        let approvalCommands: ShellCommands | null = null;
        let message = detail;
        if (
          response.status === 403 &&
          (code === "endpoint_not_approved" || errorKind === "endpoint_not_approved")
        ) {
          if (requestOptions.approvalContext) {
            try {
              approvalCommands = buildApproveEndpointCommands(
                requestOptions.approvalContext,
              );
            } catch {
              approvalCommands = null;
            }
          }
          message = approvalCommands
            ? "Endpoint not approved by callbench serve. Restart the bridge with --allow-endpoint using the PowerShell or Bash command shown below."
            : detail;
        }
        throw new LiveApiError({
          status: response.status,
          code,
          errorKind,
          message,
          detail,
          approvalCommands,
        });
      }

      if (!parsedJson.ok) {
        throw new LiveApiError({
          status: response.status,
          code: "invalid_response",
          message: `CallBench engine returned invalid JSON: ${parsedJson.error}`,
        });
      }
      const parsed = schema.safeParse(parsedJson.value);
      if (!parsed.success) {
        throw new LiveApiError({
          status: response.status,
          code: "invalid_response",
          message: `CallBench engine response did not match the expected schema: ${formatZodIssues(parsed.error)}`,
        });
      }
      return parsed.data;
    } finally {
      abortBundle.cleanup();
    }
  }

  async function probeHealth(
    probeOptions: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<HealthProbeResult> {
    const timeoutMs = probeOptions.timeoutMs ?? healthTimeoutMs;
    const abortBundle = createAbortBundle(timeoutMs, probeOptions.signal);
    try {
      const response = await doFetch(`${apiBase}/api/v1/health`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: abortBundle.signal,
      });
      if (abortBundle.didTimeout()) {
        return {
          online: false,
          health: null,
          reason: "Local CallBench engine health probe timed out.",
        };
      }
      if (!response.ok) {
        return {
          online: false,
          health: null,
          reason: `Local CallBench engine health check returned HTTP ${response.status}.`,
        };
      }
      const text = await readResponseText(response, abortBundle.signal);
      const parsedJson = parseJsonText(text);
      if (!parsedJson.ok) {
        return { online: false, health: null, reason: "Health check response was not JSON." };
      }
      const parsed = HealthSchema.safeParse(parsedJson.value);
      if (!parsed.success) {
        return {
          online: false,
          health: null,
          reason: "Health check response did not match the CallBench bridge schema.",
        };
      }
      if (!parsed.data.ok) {
        return {
          online: false,
          health: null,
          reason: "Local CallBench engine is offline.",
        };
      }
      return { online: true, health: parsed.data, reason: null };
    } catch (error) {
      const timedOut = abortBundle.didTimeout();
      const aborted =
        timedOut ||
        abortBundle.signal.aborted ||
        (error instanceof Error && error.name === "AbortError");
      return {
        online: false,
        health: null,
        reason: timedOut
          ? "Local CallBench engine health probe timed out."
          : aborted
            ? "Local CallBench engine health probe was cancelled."
            : "Local CallBench engine is offline.",
      };
    } finally {
      abortBundle.cleanup();
    }
  }

  return {
    baseUrl: apiBase,
    probeHealth,

    async getHealth(options: LiveApiCallOptions = {}): Promise<Health> {
      return request("GET", "/api/v1/health", HealthSchema, undefined, {
        signal: options.signal,
      });
    },

    async getProviders(options: LiveApiCallOptions = {}): Promise<ProvidersResponse> {
      return request("GET", "/api/v1/providers", ProvidersResponseSchema, undefined, {
        signal: options.signal,
      });
    },

    async fetchProviders(options: LiveApiCallOptions = {}): Promise<ProvidersResponse> {
      return request("GET", "/api/v1/providers", ProvidersResponseSchema, undefined, {
        signal: options.signal,
      });
    },

    async createSession(
      payload: CreateSessionRequest,
      options: LiveApiCallOptions = {},
    ): Promise<SessionSnapshot> {
      let body: Record<string, unknown> = {
        scenario: payload.scenario,
        agent_mode: payload.agent_mode,
      };
      if (payload.session_id?.trim()) body.session_id = payload.session_id.trim();
      if (payload.system_prompt !== undefined && payload.system_prompt !== null) {
        body.system_prompt = payload.system_prompt;
      }
      if (payload.build_id?.trim()) body.build_id = payload.build_id.trim();
      if (payload.agent_mode === "live-endpoint") {
        body = { ...body, ...buildEndpointFields(payload) };
      }
      return request(
        "POST",
        "/api/v1/sessions",
        SessionSnapshotSchema,
        body,
        {
          signal: options.signal,
          ...(payload.agent_mode === "live-endpoint"
            ? { approvalContext: approvalContextFor(payload) }
            : {}),
        },
      );
    },

    async getSession(
      sessionId: string,
      options: LiveApiCallOptions = {},
    ): Promise<SessionSnapshot> {
      return request(
        "GET",
        `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
        SessionSnapshotSchema,
        undefined,
        { signal: options.signal },
      );
    },

    async sendMessage(
      sessionId: string,
      text: string,
      options: LiveApiCallOptions = {},
    ): Promise<TurnResult> {
      if (typeof text !== "string" || !text.trim()) {
        throw new LiveApiError({
          status: 400,
          code: "invalid_request",
          message: "Message text must be non-empty.",
        });
      }
      if (text.length > 4000) {
        throw new LiveApiError({
          status: 400,
          code: "invalid_request",
          message: "Message text exceeds the maximum of 4000 characters.",
        });
      }
      return request(
        "POST",
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/message`,
        TurnResultSchema,
        { text },
        { signal: options.signal },
      );
    },

    async sendSessionMessage(
      sessionId: string,
      text: string,
      options: LiveApiCallOptions = {},
    ): Promise<TurnResult> {
      if (typeof text !== "string" || !text.trim()) {
        throw new LiveApiError({
          status: 400,
          code: "invalid_request",
          message: "Message text must be non-empty.",
        });
      }
      if (text.length > 4000) {
        throw new LiveApiError({
          status: 400,
          code: "invalid_request",
          message: "Message text exceeds the maximum of 4000 characters.",
        });
      }
      return request(
        "POST",
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/message`,
        TurnResultSchema,
        { text },
        { signal: options.signal },
      );
    },

    async finishSession(
      sessionId: string,
      options: LiveApiCallOptions = {},
    ): Promise<FinishSessionResponse> {
      return request(
        "POST",
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/finish`,
        FinishSessionResponseSchema,
        {},
        { signal: options.signal },
      );
    },

    async deleteSession(
      sessionId: string,
      options: LiveApiCallOptions = {},
    ): Promise<DeleteSessionResponse> {
      return request(
        "DELETE",
        `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
        DeleteSessionResponseSchema,
        undefined,
        { signal: options.signal },
      );
    },

    async runLiveSuite(
      payload: RunLiveSuiteRequest,
      options: LiveApiCallOptions = {},
    ): Promise<RunLiveSuiteResponse> {
      let body: Record<string, unknown> = { mode: payload.mode };
      if (payload.cases && payload.cases.length > 0) body.cases = [...payload.cases];
      if (typeof payload.include_baseline === "boolean") {
        body.include_baseline = payload.include_baseline;
      }
      if (payload.prompt_version?.trim()) body.prompt_version = payload.prompt_version.trim();
      if (payload.source_sha?.trim()) body.source_sha = payload.source_sha.trim();
      if (payload.mode === "live-endpoint") {
        body = { ...body, ...buildEndpointFields(payload) };
      }
      return request(
        "POST",
        "/api/v1/runs/live",
        RunLiveSuiteResponseSchema,
        body,
        {
          signal: options.signal,
          ...(payload.mode === "live-endpoint"
            ? { approvalContext: approvalContextFor(payload) }
            : {}),
        },
      );
    },
  };
}

export type LiveApiClient = ReturnType<typeof createLiveApiClient>;

/** Convenience default client used by dashboard views; safe to share. */
export const liveApi = createLiveApiClient();

export function isEndpointNotApprovedError(error: unknown): error is LiveApiError {
  return error instanceof LiveApiError && error.isEndpointNotApproved;
}
