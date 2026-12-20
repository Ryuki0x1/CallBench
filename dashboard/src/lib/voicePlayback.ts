/**
 * Isolated, opt-in Groq read-aloud playback client for Live Agent Test (CB-306C).
 *
 * Contract with the local `callbench serve` bridge:
 * - `POST /api/v1/voice` with JSON body containing exactly `{ text, voice }`
 *   where `voice` is one of `hannah` / `daniel` / `autumn` (lowercase).
 * - Success returns HTTP 200 with `audio/wav` bytes.
 * - Requests are never truncated client-side: replies longer than 200
 *   characters are rejected before any network call.
 * - There is no automatic fallback to browser speech or to another provider.
 */

export const VOICE_API_PATH = "/api/v1/voice";
export const GROQ_VOICE_MAX_CHARS = 200;

export const ALLOWED_GROQ_VOICES = ["hannah", "daniel", "autumn"] as const;
export type GroqVoiceId = (typeof ALLOWED_GROQ_VOICES)[number];

export const GROQ_VOICE_OPTIONS: ReadonlyArray<{ id: GroqVoiceId; label: string }> = [
  { id: "hannah", label: "Hannah" },
  { id: "daniel", label: "Daniel" },
  { id: "autumn", label: "Autumn" },
];

export type VoiceChoice = "browser" | GroqVoiceId;

export const VOICE_CHOICE_OPTIONS: ReadonlyArray<{ id: VoiceChoice; label: string }> = [
  { id: "browser", label: "Browser speech (default)" },
  { id: "hannah", label: "Groq · Hannah" },
  { id: "daniel", label: "Groq · Daniel" },
  { id: "autumn", label: "Groq · Autumn" },
];

export function groqVoiceLabel(voice: GroqVoiceId): string {
  return GROQ_VOICE_OPTIONS.find((option) => option.id === voice)?.label ?? voice;
}

export type VoicePlaybackErrorKind =
  | "aborted"
  | "audio_unavailable"
  | "empty_text"
  | "invalid_voice"
  | "network_error"
  | "overlong"
  | "disabled"
  | "rate_limited"
  | "quota_exhausted"
  | "invalid_response"
  | "http_error"
  | "playback_failed";

export class VoicePlaybackError extends Error {
  readonly kind: VoicePlaybackErrorKind;
  readonly status: number | null;
  readonly detail: string;

  constructor(args: {
    kind: VoicePlaybackErrorKind;
    message: string;
    status?: number | null;
    detail?: string;
  }) {
    super(args.message);
    this.name = "VoicePlaybackError";
    this.kind = args.kind;
    this.status = args.status ?? null;
    this.detail = args.detail ?? "";
  }
}

/** Python-compatible character count (Unicode code points, not UTF-16 units). */
export function countVoiceCharacters(text: string): number {
  return Array.from(text).length;
}

export function buildGroqVoiceUrl(baseUrl = ""): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return `${trimmed}${VOICE_API_PATH}`;
}

export function overlongVoiceMessage(charCount: number): string {
  return (
    `Groq read-aloud supports at most ${GROQ_VOICE_MAX_CHARS} characters per request. ` +
    `This reply is ${charCount} characters, so nothing was sent and the reply was not truncated. ` +
    "Switch to browser speech or use a shorter reply."
  );
}

export function isVoiceAbortError(error: unknown, signal?: AbortSignal): boolean {
  return (
    signal?.aborted === true ||
    (error instanceof Error && error.name === "AbortError") ||
    (error instanceof VoicePlaybackError && error.kind === "aborted")
  );
}

/**
 * Read only the machine-readable error code from a bridge error response.
 * Arbitrary server/upstream text is deliberately discarded so it can never be
 * rendered in the dashboard.
 */
async function readVoiceErrorCode(response: Response): Promise<string | null> {
  try {
    const text = await response.text();
    if (!text) return null;
    try {
      const parsed = JSON.parse(text) as { code?: unknown; error_kind?: unknown };
      for (const candidate of [parsed.code, parsed.error_kind]) {
        if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
      }
    } catch {
      // Non-JSON error bodies are never shown.
    }
  } catch {
    // Unreadable error bodies are never shown.
  }
  return null;
}

export interface GroqVoiceRequestOptions {
  readonly text: string;
  readonly voice: GroqVoiceId;
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

/**
 * Request WAV audio for one delivered reply from the local bridge.
 * Validates the 200-character limit BEFORE fetch so overlong text is never
 * truncated and never leaves the browser.
 */
export async function requestGroqVoiceAudio(
  options: GroqVoiceRequestOptions,
): Promise<Blob> {
  const { text, voice, signal } = options;
  if (!(ALLOWED_GROQ_VOICES as readonly string[]).includes(voice)) {
    throw new VoicePlaybackError({
      kind: "invalid_voice",
      message: "Groq read-aloud voice must be Hannah, Daniel, or Autumn.",
    });
  }
  if (typeof text !== "string" || !text.trim()) {
    throw new VoicePlaybackError({
      kind: "empty_text",
      message: "Groq read-aloud needs non-empty delivered reply text.",
    });
  }
  const charCount = countVoiceCharacters(text);
  if (charCount > GROQ_VOICE_MAX_CHARS) {
    throw new VoicePlaybackError({
      kind: "overlong",
      message: overlongVoiceMessage(charCount),
    });
  }
  if (signal?.aborted) {
    throw new VoicePlaybackError({
      kind: "aborted",
      message: "Groq read-aloud request was cancelled.",
    });
  }

  const fetchImpl =
    options.fetchImpl ??
    ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));

  let response: Response;
  try {
    response = await fetchImpl(buildGroqVoiceUrl(options.baseUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "audio/wav",
      },
      // Exactly the documented bridge contract: { text, voice } only.
      body: JSON.stringify({ text, voice }),
      signal,
    });
  } catch (error) {
    if (isVoiceAbortError(error, signal)) {
      throw new VoicePlaybackError({
        kind: "aborted",
        message: "Groq read-aloud request was cancelled.",
      });
    }
    throw new VoicePlaybackError({
      kind: "network_error",
      message:
        "Could not reach the local CallBench server for Groq read-aloud. " +
        "Start the local server with callbench serve --voice-provider groq. " +
        "No automatic fallback was used.",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  if (signal?.aborted) {
    throw new VoicePlaybackError({
      kind: "aborted",
      message: "Groq read-aloud request was cancelled.",
    });
  }

  if (!response.ok) {
    const code = await readVoiceErrorCode(response);
    if (signal?.aborted) {
      throw new VoicePlaybackError({
        kind: "aborted",
        message: "Groq read-aloud request was cancelled.",
      });
    }
    if (response.status === 503) {
      throw new VoicePlaybackError({
        kind: "disabled",
        status: 503,
        detail: code ?? "",
        message:
          "Groq read-aloud is disabled or unavailable on the local server (HTTP 503). " +
          "Start the local server with callbench serve --voice-provider groq. " +
          "No automatic fallback was used.",
      });
    }
    if (response.status === 429) {
      if (code === "voice_quota_exhausted") {
        throw new VoicePlaybackError({
          kind: "quota_exhausted",
          status: 429,
          detail: code,
          message:
            "Groq read-aloud reached the local bridge's process lifetime voice limit " +
            "(HTTP 429, voice_quota_exhausted). This cap is not temporary: restart the local " +
            "CallBench bridge to start a new process with a fresh lifetime cap, then try another " +
            "reply. No automatic fallback was used.",
        });
      }
      throw new VoicePlaybackError({
        kind: "rate_limited",
        status: 429,
        detail: code ?? "",
        message:
          "Groq read-aloud is temporarily busy or rate-limited (HTTP 429). Wait before trying " +
          "another reply; this is a temporary limit, not the local bridge's process lifetime " +
          "cap. No automatic fallback was used.",
      });
    }
    throw new VoicePlaybackError({
      kind: "http_error",
      status: response.status,
      detail: code ?? "",
      message: `Groq read-aloud failed (HTTP ${response.status}). No automatic fallback was used.`,
    });
  }

  const contentType = response.headers?.get?.("content-type")?.trim().toLowerCase() ?? "";
  if (contentType && !/^audio\/(wav|wave|x-wav)(\s*;|$)/.test(contentType)) {
    throw new VoicePlaybackError({
      kind: "invalid_response",
      status: response.status,
      message:
        `Groq read-aloud expected audio/wav from ${VOICE_API_PATH} but received ${contentType}. ` +
        "No automatic fallback was used.",
    });
  }

  let blob: Blob;
  try {
    blob = await response.blob();
  } catch (error) {
    if (isVoiceAbortError(error, signal)) {
      throw new VoicePlaybackError({
        kind: "aborted",
        message: "Groq read-aloud request was cancelled.",
      });
    }
    throw new VoicePlaybackError({
      kind: "invalid_response",
      status: response.status,
      message:
        `Could not read the audio/wav response from ${VOICE_API_PATH}. ` +
        "No automatic fallback was used.",
      detail: error instanceof Error ? error.message : String(error),
    });
  }
  if (signal?.aborted) {
    throw new VoicePlaybackError({
      kind: "aborted",
      message: "Groq read-aloud request was cancelled.",
    });
  }
  if (!blob || blob.size === 0) {
    throw new VoicePlaybackError({
      kind: "invalid_response",
      status: response.status,
      message:
        `Groq read-aloud returned empty audio from ${VOICE_API_PATH}. ` +
        "No automatic fallback was used.",
    });
  }
  return blob;
}

export interface GroqAudioPlayerCallbacks {
  readonly onStart?: () => void;
  readonly onEnd?: () => void;
  readonly onError?: (error: VoicePlaybackError) => void;
  /** Called when autoplay policy rejects play() with NotAllowedError. The fetched WAV stays alive for a user-gesture retry. */
  readonly onBlocked?: () => void;
}

export interface GroqAudioPlayerHandle {
  readonly stop: () => void;
  /** Retry playback on the already-fetched WAV object URL (call from a user gesture). */
  readonly play: () => void;
}

export function isAudioPlaybackSupported(): boolean {
  return (
    typeof Audio !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  );
}

export function isAutoplayBlockedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "NotAllowedError"
  );
}

/**
 * Play a WAV blob through an object URL with deterministic cleanup: the URL is
 * revoked exactly once on end, error, or stop, and handlers are detached so a
 * stale Audio element can never drive UI callbacks.
 */
export function playGroqAudioBlob(
  blob: Blob,
  callbacks: GroqAudioPlayerCallbacks = {},
): GroqAudioPlayerHandle {
  if (!isAudioPlaybackSupported()) {
    throw new VoicePlaybackError({
      kind: "audio_unavailable",
      message:
        "Groq read-aloud audio playback is unavailable in this browser " +
        "(Audio or URL.createObjectURL is missing). No reply text was sent to Groq.",
    });
  }
  const objectUrl = URL.createObjectURL(blob);
  let audio: HTMLAudioElement;
  try {
    audio = new Audio();
  } catch (error) {
    try {
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(objectUrl);
      }
    } catch {
      // Revocation is best-effort.
    }
    throw new VoicePlaybackError({
      kind: "playback_failed",
      message: "Could not create the Groq read-aloud audio player. No automatic fallback was used.",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  let stopped = false;
  let revoked = false;
  const revoke = () => {
    if (revoked) return;
    revoked = true;
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // Revocation is best-effort.
    }
  };
  const detach = () => {
    audio.onplaying = null;
    audio.onended = null;
    audio.onerror = null;
  };
  const teardown = () => {
    detach();
    try {
      audio.pause();
    } catch {
      // Pause is best-effort.
    }
    try {
      audio.src = "";
    } catch {
      // Clearing src is best-effort.
    }
    revoke();
  };
  const finish = (outcome: "end" | "error") => {
    if (stopped) return;
    stopped = true;
    teardown();
    if (outcome === "end") {
      callbacks.onEnd?.();
    } else {
      callbacks.onError?.(
        new VoicePlaybackError({
          kind: "playback_failed",
          message: "Groq read-aloud audio playback failed. No automatic fallback was used.",
        }),
      );
    }
  };

  audio.onplaying = () => {
    if (stopped) return;
    callbacks.onStart?.();
  };
  audio.onended = () => finish("end");
  audio.onerror = () => finish("error");
  audio.src = objectUrl;

  const handlePlayFailure = (error: unknown) => {
    if (stopped) return;
    if (isAutoplayBlockedError(error)) {
      // Keep the object URL, audio element, and fetched WAV intact so the
      // user can retry from a real gesture without refetching.
      callbacks.onBlocked?.();
      return;
    }
    finish("error");
  };
  const attemptPlay = () => {
    if (stopped) return;
    let playResult: Promise<void> | void;
    try {
      playResult = audio.play();
    } catch (error) {
      handlePlayFailure(error);
      return;
    }
    if (playResult && typeof playResult.then === "function") {
      // Always handle the play() rejection: NotAllowedError becomes the manual
      // "Play reply" path; any other failure tears down cleanly.
      playResult.then(undefined, (error: unknown) => {
        handlePlayFailure(error);
      });
    }
  };

  attemptPlay();

  return {
    stop: () => {
      if (stopped) {
        revoke();
        return;
      }
      stopped = true;
      teardown();
    },
    play: () => {
      attemptPlay();
    },
  };
}
