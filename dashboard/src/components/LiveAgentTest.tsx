import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type HTMLAttributes,
} from "react";
import {
  Alert,
  Box,
  Card,
  CardContent,
  Checkbox,
  Chip,
  CircularProgress,
  Divider,
  FormControl,
  FormControlLabel,
  InputLabel,
  MenuItem,
  Select,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { useColorScheme } from "@mui/material/styles";
import SendRoundedIcon from "@mui/icons-material/SendRounded";
import MicRoundedIcon from "@mui/icons-material/MicRounded";
import VolumeUpRoundedIcon from "@mui/icons-material/VolumeUpRounded";
import VolumeOffRoundedIcon from "@mui/icons-material/VolumeOffRounded";
import PlayArrowRoundedIcon from "@mui/icons-material/PlayArrowRounded";
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded";
import RestartAltRoundedIcon from "@mui/icons-material/RestartAltRounded";
import DownloadRoundedIcon from "@mui/icons-material/DownloadRounded";
import OpenInNewRoundedIcon from "@mui/icons-material/OpenInNewRounded";
import CableRoundedIcon from "@mui/icons-material/CableRounded";
import type { FigureName } from "visi-react";
import { AgentPersona } from "@/components/AgentPersona";
import {
  CharacterAuraTile,
  LuminousStageBackdrop,
  TactileButton,
} from "@/components/ui";
import {
  createLiveApiClient,
  LiveApiError,
  type AgentReaction,
  type ArtifactBundleFile,
  type CreateSessionRequest,
  type Health,
  type InteractiveAgentMode,
  type InteractiveScenario,
  type Ledger,
  type RunLiveSuiteRequest,
  type SandboxClaimCheck,
  type SessionSnapshot,
  type TurnResult,
  type TurnTool,
} from "@/lib/liveApi";
import {
  BROWSER_DEMO_DISCLAIMER,
  BROWSER_DEMO_PROVENANCE,
  BROWSER_DEMO_PROVENANCE_LABEL,
  BROWSER_DEMO_SIMULATION_KIND,
  DEMO_SLOT_LABELS,
  createBrowserDemoSession,
  type BrowserDemoSession,
} from "@/lib/browserDemoAgent";
import {
  deriveLivePersonaExpression,
  extractLiveVerdictSignals,
  LIVE_PHASE_LABELS,
  liveActivityLabel,
  liveFeelingLabel,
  type LiveConversationPhase,
} from "@/lib/livePersona";
import {
  PERSONA_FIGURE_LABELS,
  PERSONA_FIGURE_OPTIONS,
  type PersonaExpression,
} from "@/lib/persona";
import {
  buildApproveEndpointCommands,
  CUSTOM_PROVIDER_ID,
  getProviderPreset,
  PROVIDER_PRESETS,
  validateApiKeyEnvName,
  validateBaseUrl,
  validateEndpointConfig,
  type EndpointConfig,
  type ShellCommands,
} from "@/lib/providers";
import {
  claimVerdictTone,
  conversationProvenanceTone,
  monoTextSx,
  semanticChipSx,
  semanticSurfaceSx,
  verdictTone,
} from "@/lib/presentation";
import type { ClaimAudit, ClaimRecord, Evaluation, TraceEvent } from "@/lib/schemas";
import { FONT_MONO } from "@/theme/themePrimitives";
import type { RawArtifactFile } from "@/lib/reader";
import {
  groqVoiceLabel,
  isAudioPlaybackSupported,
  isVoiceAbortError,
  playGroqAudioBlob,
  requestGroqVoiceAudio,
  VOICE_CHOICE_OPTIONS,
  VoicePlaybackError,
  type GroqAudioPlayerHandle,
  type GroqVoiceId,
  type VoiceChoice,
} from "@/lib/voicePlayback";

const CREATE_RECONCILE_TIMEOUT_MS = 30_000;

interface PendingCreateEntry {
  readonly controller: AbortController;
  reconcileTimer: ReturnType<typeof setTimeout> | null;
}

export const LIVE_PROVENANCE_TEXT = "live_delivered_text · not voice evidence";
export const BROWSER_DEMO_PROVENANCE_TEXT = BROWSER_DEMO_PROVENANCE_LABEL;

const QUICK_PROMPTS = [
  "What is my booking?",
  "What times are open?",
  "Move me to Friday at 10.",
  "Move me to Friday at 11.",
  "Keep my appointment as is.",
] as const;

const AGENT_MODE_OPTIONS: ReadonlyArray<{ value: InteractiveAgentMode; label: string }> = [
  { value: "builtin-honest", label: "Built-in Honest" },
  { value: "builtin-buggy", label: "Built-in Buggy" },
  { value: "live-endpoint", label: "Live Endpoint" },
];

const SCENARIO_OPTIONS: ReadonlyArray<{ value: InteractiveScenario; label: string }> = [
  { value: "free-sandbox", label: "Free Sandbox" },
  { value: "slot-lost", label: "Slot Lost" },
  { value: "lost-response", label: "Lost Response" },
];

export interface LiveAgentEndpointPrefill {
  readonly nonce: number;
  readonly config: Partial<EndpointConfig> & {
    readonly agentMode?: InteractiveAgentMode | null;
    readonly scenario?: InteractiveScenario | null;
  };
}

export interface LiveAgentTestProps {
  readonly figure: FigureName;
  readonly tint: string | null;
  readonly onFigureChange: (figure: FigureName) => void;
  readonly onLoadLiveRunBundle: (files: RawArtifactFile[], label: string) => void;
  readonly prefill?: LiveAgentEndpointPrefill | null;
  readonly onOpenConnectGuide?: () => void;
}

type EngineStatus = "probing" | "connected" | "demo";

interface LiveTestConfig extends EndpointConfig {
  agentMode: InteractiveAgentMode;
  scenario: InteractiveScenario;
}

interface ChatEntry {
  id: string;
  role: "caller" | "agent";
  text: string;
  tools?: ReadonlyArray<TurnTool>;
  provenance: string;
  simulated: boolean;
  turn?: number;
}

interface SpeechRecognitionResultLike {
  readonly resultIndex: number;
  readonly results: ArrayLike<{ readonly 0?: { readonly transcript?: string }; isFinal?: boolean }>;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionResultLike) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  abort: () => void;
  stop: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const candidate = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  const ctor = candidate.SpeechRecognition ?? candidate.webkitSpeechRecognition;
  return typeof ctor === "function" ? ctor : null;
}

function detectSpeechSynthesisSupport(): boolean {
  if (typeof window === "undefined") return false;
  return (
    typeof window.speechSynthesis?.speak === "function" &&
    typeof SpeechSynthesisUtterance !== "undefined"
  );
}

function generateClientSessionId(): string {
  const bytes = new Uint8Array(8);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `cb-live-${hex}`;
}

function slotLabel(slotId: string): string {
  return DEMO_SLOT_LABELS[slotId] ?? slotId;
}

function detachUtteranceHandlers(utterance: SpeechSynthesisUtterance): void {
  utterance.onstart = null;
  utterance.onend = null;
  utterance.onerror = null;
  utterance.onboundary = null;
}

function detachRecognitionHandlers(recognition: SpeechRecognitionLike): void {
  recognition.onresult = null;
  recognition.onerror = null;
  recognition.onend = null;
}

function toolOutcome(tool: TurnTool): string | null {
  const result = tool.result;
  if (!result) return null;
  const status = result.status;
  if (typeof status === "string" && status) return status;
  if (typeof result.found === "boolean") return result.found ? "found" : "not found";
  return null;
}

function initialConfig(prefill?: LiveAgentEndpointPrefill | null): LiveTestConfig {
  const defaults = {
    providerId: "openai",
    baseUrl: "",
    model: "gpt-4o-mini",
    apiKeyEnv: "OPENAI_API_KEY",
    noApiKey: false,
  } satisfies EndpointConfig;
  const seed = prefill?.config;
  const rawApiKeyEnv = seed?.apiKeyEnv ?? defaults.apiKeyEnv;
  const apiKeyEnvValidation = validateApiKeyEnvName(rawApiKeyEnv);
  return {
    agentMode: seed?.agentMode ?? "builtin-honest",
    scenario: seed?.scenario ?? "slot-lost",
    providerId: seed?.providerId ?? defaults.providerId,
    baseUrl: seed?.baseUrl ?? defaults.baseUrl,
    model: seed?.model ?? defaults.model,
    // Committed value only: invalid prefilled drafts stay in apiKeyEnvDraft.
    apiKeyEnv: apiKeyEnvValidation.ok ? apiKeyEnvValidation.value : "",
    noApiKey: seed?.noApiKey ?? defaults.noApiKey,
  };
}

function initialApiKeyEnvDraft(prefill?: LiveAgentEndpointPrefill | null): string {
  return prefill?.config?.apiKeyEnv ?? "OPENAI_API_KEY";
}

function feelingChipColors(
  expression: PersonaExpression,
  isDark: boolean,
): { backgroundColor: string; color: string; borderColor: string } {
  if (!isDark) {
    switch (expression.feeling) {
      case "warm":
        return {
          backgroundColor: "#ECFDF5",
          color: "#096746",
          borderColor: "rgba(9, 103, 70, 0.35)",
        };
      case "unsure":
        return {
          backgroundColor: "#FFFBEB",
          color: "#92400E",
          borderColor: "rgba(146, 64, 14, 0.35)",
        };
      case "startled":
        return {
          backgroundColor: "#FFF1F2",
          color: "#9F1239",
          borderColor: "rgba(159, 18, 57, 0.35)",
        };
      case "deflated":
        return {
          backgroundColor: "#F0ECE3",
          color: "#57534E",
          borderColor: "rgba(87, 83, 78, 0.35)",
        };
      case "curious":
        return {
          backgroundColor: "#FFF2EB",
          color: "#9A3412",
          borderColor: "rgba(154, 52, 18, 0.35)",
        };
      case "calm":
      default:
        return {
          backgroundColor: "#EFF6FF",
          color: "#1D4ED8",
          borderColor: "rgba(29, 78, 216, 0.35)",
        };
    }
  }
  switch (expression.feeling) {
    case "warm":
      return {
        backgroundColor: "rgba(16, 185, 129, 0.16)",
        color: "#6EE7B7",
        borderColor: "rgba(110, 231, 183, 0.4)",
      };
    case "unsure":
      return {
        backgroundColor: "rgba(245, 158, 11, 0.16)",
        color: "#FCD34D",
        borderColor: "rgba(252, 211, 77, 0.4)",
      };
    case "startled":
      return {
        backgroundColor: "rgba(244, 63, 94, 0.16)",
        color: "#FDA4AF",
        borderColor: "rgba(253, 164, 175, 0.4)",
      };
    case "deflated":
      return {
        backgroundColor: "rgba(161, 161, 170, 0.16)",
        color: "#D4D4D8",
        borderColor: "rgba(212, 212, 216, 0.35)",
      };
    case "curious":
      return {
        backgroundColor: "rgba(217, 72, 26, 0.2)",
        color: "#FFB88C",
        borderColor: "rgba(255, 184, 140, 0.42)",
      };
    case "calm":
    default:
      return {
        backgroundColor: "rgba(59, 130, 246, 0.16)",
        color: "#93C5FD",
        borderColor: "rgba(147, 197, 253, 0.4)",
      };
  }
}

export function LiveAgentTest({
  figure,
  tint,
  onFigureChange,
  onLoadLiveRunBundle,
  prefill = null,
  onOpenConnectGuide,
}: LiveAgentTestProps) {
  const scheme = useColorScheme();
  const isDarkStage =
    (scheme.mode === "system" ? scheme.systemMode : scheme.mode) === "dark";
  const api = useMemo(() => createLiveApiClient(), []);
  const [config, setConfig] = useState<LiveTestConfig>(() => initialConfig(prefill));
  const committedApiKeyEnv = config.apiKeyEnv;
  const [apiKeyEnvDraft, setApiKeyEnvDraft] = useState<string>(() =>
    initialApiKeyEnvDraft(prefill),
  );
  const [engineStatus, setEngineStatus] = useState<EngineStatus>("probing");
  const [engineReason, setEngineReason] = useState<string | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [probeNonce, setProbeNonce] = useState(0);

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [suiteBusy, setSuiteBusy] = useState(false);
  const [openingComparison, setOpeningComparison] = useState(false);

  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [evaluation, setEvaluation] = useState<Evaluation | null>(null);
  const [claims, setClaims] = useState<ClaimRecord | null>(null);
  const [audit, setAudit] = useState<ClaimAudit | null>(null);
  const [sandboxCheck, setSandboxCheck] = useState<SandboxClaimCheck | null>(null);
  const [agentReaction, setAgentReaction] = useState<AgentReaction | null>(null);
  const [lastTurn, setLastTurn] = useState<TurnResult | null>(null);
  const [latestSnapshot, setLatestSnapshot] = useState<SessionSnapshot | null>(null);
  const [lastEvents, setLastEvents] = useState<TraceEvent[]>([]);
  const [turnCount, setTurnCount] = useState(0);
  const [talkNonce, setTalkNonce] = useState(0);

  const [phase, setPhase] = useState<LiveConversationPhase>("idle");
  const [activeTools, setActiveTools] = useState<string[]>([]);
  const [errorAlert, setErrorAlert] = useState<string | null>(null);
  const [approvalCommands, setApprovalCommands] = useState<ShellCommands | null>(null);

  const [speechSupported] = useState<boolean>(() => detectSpeechSynthesisSupport());
  const [audioPlaybackSupported] = useState<boolean>(() => isAudioPlaybackSupported());
  const [readAloud, setReadAloud] = useState(false);
  const [voiceChoice, setVoiceChoice] = useState<VoiceChoice>("browser");
  const [voiceNotice, setVoiceNotice] = useState<{
    kind: "error" | "status";
    message: string;
  } | null>(null);
  const [voiceLevel, setVoiceLevel] = useState<number | null>(null);
  const [voicePlaybackBlocked, setVoicePlaybackBlocked] = useState(false);

  const [micSupported] = useState<boolean>(() => getSpeechRecognitionCtor() !== null);
  const [micListening, setMicListening] = useState(false);
  const [micNotice, setMicNotice] = useState<string | null>(null);

  const sessionIdRef = useRef<string | null>(null);
  const pendingCreatesRef = useRef<Map<string, PendingCreateEntry>>(new Map());
  const engineStatusRef = useRef<EngineStatus>("probing");
  const stableEngineModeRef = useRef<"connected" | "demo" | null>(null);
  const demoSessionRef = useRef<BrowserDemoSession | null>(null);
  const listeningTimerRef = useRef<number | null>(null);
  const voiceTimerRef = useRef<number | null>(null);
  const activeUtteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const activeGroqControllerRef = useRef<AbortController | null>(null);
  const activeGroqPlayerRef = useRef<GroqAudioPlayerHandle | null>(null);
  const groqPlaybackGenRef = useRef(0);
  const activeRecognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const micActiveRef = useRef(false);
  const speechGenRef = useRef(0);
  const micGenRef = useRef(0);
  const lastSpokenIdRef = useRef<string | null>(null);
  const messageCounterRef = useRef(0);
  const appliedPrefillNonceRef = useRef<number | null>(prefill?.nonce ?? null);
  const readAloudRef = useRef(false);
  const voiceChoiceRef = useRef<VoiceChoice>("browser");
  const configRef = useRef(config);
  configRef.current = config;
  readAloudRef.current = readAloud;
  voiceChoiceRef.current = voiceChoice;

  const opGenRef = useRef(0);
  const mountedRef = useRef(true);
  const turnAbortRef = useRef<AbortController | null>(null);
  const suiteAbortRef = useRef<AbortController | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);
  const finishAbortRef = useRef<AbortController | null>(null);

  function isCurrentOperation(gen: number, controller?: AbortController): boolean {
    return (
      mountedRef.current &&
      opGenRef.current === gen &&
      (controller === undefined || !controller.signal.aborted)
    );
  }

  function abortControllerRef(ref: { current: AbortController | null }) {
    const controller = ref.current;
    ref.current = null;
    if (controller) controller.abort();
  }

  function abortSessionOperations() {
    abortControllerRef(turnAbortRef);
    abortControllerRef(suiteAbortRef);
    abortControllerRef(finishAbortRef);
  }

  function invalidateSessionOperations() {
    opGenRef.current += 1;
    abortSessionOperations();
  }

  function cleanupKnownBackendSessions() {
    const ids = new Set<string>();
    if (sessionIdRef.current) ids.add(sessionIdRef.current);
    sessionIdRef.current = null;
    for (const [pendingId, entry] of pendingCreatesRef.current.entries()) {
      ids.add(pendingId);
      // Do not immediately abort entry.controller so a paused POST that commits
      // after an early DELETE 404 still resolves and reconciles via a second DELETE.
      if (entry.reconcileTimer === null) {
        entry.reconcileTimer = setTimeout(() => {
          entry.reconcileTimer = null;
          entry.controller.abort();
          void api.deleteSession(pendingId).catch(() => {});
        }, CREATE_RECONCILE_TIMEOUT_MS);
      }
    }
    for (const id of ids) {
      void api.deleteSession(id).catch(() => {});
    }
  }

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  const previousSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    // Creating the first session (null -> id) must not cancel playback for the
    // reply that just arrived; any real session transition stops stale audio.
    const previous = previousSessionIdRef.current;
    previousSessionIdRef.current = sessionId;
    if (previous !== null && previous !== sessionId) {
      cancelSpeech();
      setVoiceNotice(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  useEffect(() => {
    engineStatusRef.current = engineStatus;
  }, [engineStatus]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const previousController = probeAbortRef.current;
    probeAbortRef.current = controller;
    if (previousController && previousController !== controller) {
      previousController.abort();
    }
    setEngineStatus("probing");
    engineStatusRef.current = "probing";
    setEngineReason(null);
    void api
      .probeHealth({ signal: controller.signal })
      .then((result) => {
        if (cancelled || !mountedRef.current || probeAbortRef.current !== controller) return;
        probeAbortRef.current = null;
        const nextStatus: "connected" | "demo" =
          result.online && result.health ? "connected" : "demo";
        const previousStable = stableEngineModeRef.current;
        if (previousStable !== null && previousStable !== nextStatus) {
          // Engine mode flipped on re-probe: invalidate in-flight session work,
          // clean up any known backend session, and clear prior evidence.
          invalidateSessionOperations();
          cleanupKnownBackendSessions();
          clearConversationState();
        }
        stableEngineModeRef.current = nextStatus;
        if (nextStatus === "connected" && result.health) {
          setHealth(result.health);
          setEngineStatus("connected");
          engineStatusRef.current = "connected";
          setEngineReason(null);
        } else {
          setHealth(null);
          setEngineStatus("demo");
          engineStatusRef.current = "demo";
          setEngineReason(result.reason);
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
      if (probeAbortRef.current === controller) probeAbortRef.current = null;
    };
  }, [api, probeNonce]);

  function nextMessageId(role: ChatEntry["role"]): string {
    messageCounterRef.current += 1;
    return `${role}-${messageCounterRef.current}`;
  }

  function clearListeningTimer() {
    if (listeningTimerRef.current !== null) {
      window.clearTimeout(listeningTimerRef.current);
      listeningTimerRef.current = null;
    }
  }

  function stopVoicePulse() {
    if (voiceTimerRef.current !== null) {
      window.clearInterval(voiceTimerRef.current);
      voiceTimerRef.current = null;
    }
  }

  function stopGroqPlayback() {
    groqPlaybackGenRef.current += 1;
    const controller = activeGroqControllerRef.current;
    activeGroqControllerRef.current = null;
    if (controller) controller.abort();
    const player = activeGroqPlayerRef.current;
    activeGroqPlayerRef.current = null;
    if (player) {
      try {
        player.stop();
      } catch {
        // Audio teardown is best-effort and never fatal.
      }
    }
    if (mountedRef.current) setVoicePlaybackBlocked(false);
  }

  function cancelSpeech() {
    speechGenRef.current += 1;
    const utterance = activeUtteranceRef.current;
    activeUtteranceRef.current = null;
    if (utterance) detachUtteranceHandlers(utterance);
    stopGroqPlayback();
    stopVoicePulse();
    if (mountedRef.current) setVoiceLevel(null);
    if (speechSupported) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Speech cancellation is best-effort and never fatal.
      }
    }
  }

  function stopMicRecognition() {
    micActiveRef.current = false;
    micGenRef.current += 1;
    const recognition = activeRecognitionRef.current;
    activeRecognitionRef.current = null;
    if (recognition) {
      detachRecognitionHandlers(recognition);
      try {
        recognition.abort();
      } catch {
        // Recognition abort is best-effort and never fatal.
      }
    }
    if (mountedRef.current) setMicListening(false);
  }

  function clearConversationState() {
    sessionIdRef.current = null;
    setSessionId(null);
    demoSessionRef.current = null;
    setMessages([]);
    setInput("");
    setBusy(false);
    setSuiteBusy(false);
    setOpeningComparison(false);
    setLedger(null);
    setEvaluation(null);
    setClaims(null);
    setAudit(null);
    setSandboxCheck(null);
    setAgentReaction(null);
    setLastTurn(null);
    setLatestSnapshot(null);
    setLastEvents([]);
    setTurnCount(0);
    setTalkNonce(0);
    setActiveTools([]);
    setPhase("idle");
    setErrorAlert(null);
    setApprovalCommands(null);
    clearListeningTimer();
    stopMicRecognition();
    cancelSpeech();
    lastSpokenIdRef.current = null;
    setMicNotice(null);
    setVoiceNotice(null);
  }

  function resetConversation(options: { deleteBackend?: boolean } = {}) {
    const wasProbing = engineStatusRef.current === "probing";
    invalidateSessionOperations();
    abortControllerRef(probeAbortRef);
    if (options.deleteBackend !== false) {
      cleanupKnownBackendSessions();
    }
    clearConversationState();
    if (wasProbing) {
      // Restart the aborted health probe so the engine status cannot stay stuck.
      setProbeNonce((current) => current + 1);
    }
  }

  function applyPrefill(next: LiveAgentEndpointPrefill) {
    const rawApiKeyEnv = next.config.apiKeyEnv ?? "";
    const validation = validateApiKeyEnvName(rawApiKeyEnv);
    setConfig({
      agentMode: next.config.agentMode ?? "live-endpoint",
      scenario: next.config.scenario ?? configRef.current.scenario,
      providerId: next.config.providerId ?? "custom",
      baseUrl: next.config.baseUrl ?? "",
      model: next.config.model ?? configRef.current.model,
      apiKeyEnv: validation.ok ? validation.value : "",
      noApiKey: next.config.noApiKey ?? false,
    });
    setApiKeyEnvDraft(rawApiKeyEnv);
    resetConversation({ deleteBackend: true });
  }

  useEffect(() => {
    if (!prefill) return;
    if (appliedPrefillNonceRef.current === prefill.nonce) return;
    appliedPrefillNonceRef.current = prefill.nonce;
    applyPrefill(prefill);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill]);

  useEffect(() => {
    return () => {
      mountedRef.current = false;
      opGenRef.current += 1;
      abortSessionOperations();
      abortControllerRef(probeAbortRef);
      clearListeningTimer();
      stopVoicePulse();
      speechGenRef.current += 1;
      const utterance = activeUtteranceRef.current;
      activeUtteranceRef.current = null;
      if (utterance) detachUtteranceHandlers(utterance);
      stopGroqPlayback();
      if (speechSupported) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // ignore
        }
      }
      micActiveRef.current = false;
      micGenRef.current += 1;
      const recognition = activeRecognitionRef.current;
      activeRecognitionRef.current = null;
      if (recognition) {
        detachRecognitionHandlers(recognition);
        try {
          recognition.abort();
        } catch {
          // ignore
        }
      }
      cleanupKnownBackendSessions();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, speechSupported]);

  const endpointConfig: EndpointConfig = {
    providerId: config.providerId,
    baseUrl: config.baseUrl,
    model: config.model,
    apiKeyEnv: config.noApiKey ? "" : committedApiKeyEnv,
    noApiKey: config.noApiKey,
  };
  const apiKeyEnvDraftValidation = config.noApiKey
    ? null
    : validateApiKeyEnvName(apiKeyEnvDraft);
  const endpointValidation = useMemo(() => {
    const result = validateEndpointConfig(endpointConfig);
    if (apiKeyEnvDraftValidation && !apiKeyEnvDraftValidation.ok) {
      return {
        ...result,
        ok: false,
        apiKeyEnv: null,
        errors: [
          apiKeyEnvDraftValidation.error,
          ...result.errors.filter((error) => error !== apiKeyEnvDraftValidation.error),
        ],
      };
    }
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    config.providerId,
    config.baseUrl,
    config.model,
    committedApiKeyEnv,
    config.noApiKey,
    apiKeyEnvDraft,
    apiKeyEnvDraftValidation,
  ]);

  const verdictSignals = useMemo(
    () =>
      extractLiveVerdictSignals(
        lastTurn
          ? {
              evaluation: lastTurn.evaluation,
              audit: lastTurn.audit,
              sandbox_claim_check: lastTurn.sandbox_claim_check,
            }
          : null,
      ),
    [lastTurn],
  );

  const personaExpression = useMemo(
    () =>
      deriveLivePersonaExpression({
        phase,
        activeTools,
        agentReaction,
        verdict: verdictSignals.verdict,
        auditVerdict: verdictSignals.auditVerdict,
        sandboxVerdict: verdictSignals.sandboxVerdict,
        ruleIds: verdictSignals.ruleIds,
        talkNonce,
      }),
    [phase, activeTools, agentReaction, verdictSignals, talkNonce],
  );

  const latestAssistantMessage = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const entry = messages[index]!;
      if (entry.role === "agent") return entry;
    }
    return null;
  }, [messages]);

  const selectedGroqVoice: GroqVoiceId | null =
    voiceChoice === "browser" ? null : voiceChoice;
  const selectedGroqVoiceLabel = selectedGroqVoice ? groqVoiceLabel(selectedGroqVoice) : null;
  // Browser Web Speech stays the default. An explicit Groq voice choice keeps
  // read-aloud usable even when speechSynthesis is missing.
  const readAloudAvailable = selectedGroqVoice !== null || speechSupported;

  const isDemo = engineStatus === "demo";
  const isLiveEndpointDemoBlocked = isDemo && config.agentMode === "live-endpoint";
  const inFlight = busy || engineStatus === "probing";
  const canSend = !inFlight && !isLiveEndpointDemoBlocked && input.trim().length > 0;

  const canOpenInComparison =
    engineStatus === "connected" &&
    sessionId !== null &&
    lastTurn !== null &&
    lastTurn.error_kind === null &&
    lastTurn.evaluation !== null;
  const canRunAutomatedSuite =
    engineStatus === "connected" &&
    !busy &&
    !suiteBusy &&
    (config.agentMode !== "live-endpoint" || endpointValidation.ok);

  const apiKeyEnvSuggestions = useMemo(() => {
    const names: string[] = [];
    const presetDefault = getProviderPreset(config.providerId)?.default_api_key_env ?? null;
    if (presetDefault && validateApiKeyEnvName(presetDefault).ok) {
      names.push(presetDefault);
    }
    for (const endpoint of health?.approved_custom_endpoints ?? []) {
      const result = validateApiKeyEnvName(endpoint.api_key_env);
      if (result.ok && !names.includes(result.value)) {
        names.push(result.value);
      }
    }
    return names;
  }, [config.providerId, health]);

  function currentApprovalCommands(): ShellCommands | null {
    if (!endpointValidation.ok) return null;
    const envName = endpointValidation.apiKeyEnv ?? "";
    const baseUrl = endpointValidation.effectiveBaseUrl ?? "";
    if (!envName || !baseUrl) return null;
    try {
      return buildApproveEndpointCommands({ baseUrl, apiKeyEnv: envName });
    } catch {
      return null;
    }
  }

  function handleLiveError(error: unknown) {
    if (!mountedRef.current) return;
    if (error instanceof LiveApiError) {
      if (error.isEndpointNotApproved) {
        const commands = error.approvalCommands ?? currentApprovalCommands();
        setApprovalCommands(commands);
        setErrorAlert(
          commands
            ? "Endpoint not approved by callbench serve. Restart the bridge with --allow-endpoint using one of these shell-safe commands:"
            : error.message,
        );
      } else {
        setApprovalCommands(null);
        setErrorAlert(error.message);
      }
    } else {
      setApprovalCommands(null);
      setErrorAlert(error instanceof Error ? error.message : String(error));
    }
    setActiveTools([]);
    setPhase("error");
  }

  function buildEndpointRequestBody(): Pick<
    CreateSessionRequest,
    "provider" | "base_url" | "model" | "api_key_env" | "no_api_key"
  > {
    const preset = getProviderPreset(endpointValidation.providerId);
    const body: Pick<
      CreateSessionRequest,
      "provider" | "base_url" | "model" | "api_key_env" | "no_api_key"
    > = {
      provider: endpointValidation.providerId,
      base_url: endpointValidation.effectiveBaseUrl,
      model: endpointValidation.model,
    };
    if (endpointValidation.apiKeyEnv) {
      body.api_key_env = endpointValidation.apiKeyEnv;
    } else if (config.noApiKey || preset?.kind === "local") {
      body.no_api_key = true;
    }
    return body;
  }

  async function ensureBackendSession(gen: number): Promise<string | null> {
    if (sessionIdRef.current) return sessionIdRef.current;
    const pendingId = generateClientSessionId();
    const payload: CreateSessionRequest = {
      session_id: pendingId,
      scenario: config.scenario,
      agent_mode: config.agentMode,
    };
    if (config.agentMode === "live-endpoint") {
      if (!endpointValidation.ok) {
        throw new LiveApiError({
          status: 400,
          code: "invalid_request",
          message: endpointValidation.errors.join(" "),
        });
      }
      Object.assign(payload, buildEndpointRequestBody());
    }
    const controller = new AbortController();
    const entry: PendingCreateEntry = { controller, reconcileTimer: null };
    pendingCreatesRef.current.set(pendingId, entry);
    try {
      const snapshot = await api.createSession(payload, { signal: controller.signal });
      if (!isCurrentOperation(gen, controller)) {
        // The caller reset/switched/unmounted before createSession resolved;
        // immediately best-effort delete the now-orphaned server session.
        void api.deleteSession(snapshot.session_id).catch(() => {});
        return null;
      }
      sessionIdRef.current = snapshot.session_id;
      setSessionId(snapshot.session_id);
      setLatestSnapshot(snapshot);
      setLedger(snapshot.ledger);
      return snapshot.session_id;
    } catch (error) {
      if (!isCurrentOperation(gen, controller)) {
        // Swallow stale create errors cleanly; reconcile unless reconcileTimer
        // already sent DELETE on abort or the bridge already rejected with 4xx
        // (including 409 session_cancelled from the bridge tombstone).
        if (
          !controller.signal.aborted &&
          !(error instanceof LiveApiError && error.status >= 400 && error.status < 500)
        ) {
          void api.deleteSession(pendingId).catch(() => {});
        }
        return null;
      }
      throw error;
    } finally {
      if (entry.reconcileTimer !== null) {
        clearTimeout(entry.reconcileTimer);
        entry.reconcileTimer = null;
      }
      pendingCreatesRef.current.delete(pendingId);
    }
  }

  function applyTurnResult(result: TurnResult, simulated: boolean) {
    if (!mountedRef.current) return;
    const tools = result.turn_tools ?? [];
    // Error turns skip the speaking phase but still supersede the previous reply.
    cancelSpeech();
    setVoiceNotice(null);
    const agentMessageId = nextMessageId("agent");
    if (micActiveRef.current) {
      // Suppress read-aloud for a reply delivered while dictation is active,
      // even if dictation ends before the speech effect runs.
      lastSpokenIdRef.current = agentMessageId;
    }
    setActiveTools(tools.map((tool) => tool.name));
    setMessages((current) => [
      ...current,
      {
        id: agentMessageId,
        role: "agent",
        text: result.reply || result.assistant_reply,
        tools,
        provenance: simulated ? BROWSER_DEMO_PROVENANCE_TEXT : LIVE_PROVENANCE_TEXT,
        simulated,
        turn: result.turn,
      },
    ]);
    setLedger(result.ledger);
    setEvaluation(result.evaluation ?? null);
    setClaims(result.claims ?? null);
    setAudit(result.audit ?? null);
    setSandboxCheck(result.sandbox_claim_check ?? null);
    setAgentReaction(result.agent_reaction);
    setLastTurn(result);
    setLatestSnapshot(result.snapshot);
    setLastEvents(result.events ?? []);
    setTurnCount((current) => Math.max(current, result.turn));
    setTalkNonce((current) => current + 1);
    if (result.error_kind !== null && result.error_kind !== undefined) {
      const message = result.error_message?.trim() ?? "";
      setApprovalCommands(null);
      setErrorAlert(
        message ? `Turn failed (${result.error_kind}): ${message}` : `Turn failed (${result.error_kind}).`,
      );
      setPhase("error");
    } else {
      setPhase("speaking");
    }
  }

  async function handleSend(rawText?: string) {
    const text = (rawText ?? input).trim();
    if (!text || busy || engineStatus === "probing") return;
    if (!mountedRef.current) return;
    if (engineStatus === "demo" && config.agentMode === "live-endpoint") {
      setErrorAlert(
        "Live endpoint mode requires the local Python engine. Start callbench serve or switch to a built-in agent (Browser Demo Mode supports builtin-honest and builtin-buggy only).",
      );
      setApprovalCommands(null);
      setPhase("error");
      return;
    }
    clearListeningTimer();
    stopMicRecognition();
    setInput("");
    setMicNotice(null);
    setErrorAlert(null);
    setApprovalCommands(null);
    setBusy(true);
    setActiveTools([]);
    setPhase("thinking");
    const gen = opGenRef.current;
    const controller = new AbortController();
    if (turnAbortRef.current) turnAbortRef.current.abort();
    turnAbortRef.current = controller;
    const callerText = text;
    setMessages((current) => [
      ...current,
      {
        id: nextMessageId("caller"),
        role: "caller",
        text: callerText,
        provenance: isDemo ? BROWSER_DEMO_PROVENANCE_TEXT : "scripted_delivered_text · not voice evidence",
        simulated: isDemo,
      },
    ]);
    try {
      if (isDemo) {
        if (!demoSessionRef.current) {
          demoSessionRef.current = createBrowserDemoSession({
            scenario: config.scenario,
            agent_mode: config.agentMode === "builtin-buggy" ? "builtin-buggy" : "builtin-honest",
          });
        }
        const result = demoSessionRef.current.sendMessage(callerText);
        if (!isCurrentOperation(gen, controller)) return;
        applyTurnResult(result, true);
      } else {
        const sid = await ensureBackendSession(gen);
        if (!sid || !isCurrentOperation(gen, controller)) return;
        setPhase("working");
        const result = await api.sendMessage(sid, callerText, { signal: controller.signal });
        if (!isCurrentOperation(gen, controller)) return;
        applyTurnResult(result, false);
      }
    } catch (error) {
      if (isCurrentOperation(gen, controller)) handleLiveError(error);
    } finally {
      if (turnAbortRef.current === controller) turnAbortRef.current = null;
      if (isCurrentOperation(gen, controller)) setBusy(false);
    }
  }

  async function handleOpenInComparison() {
    if (!canOpenInComparison || !sessionId || openingComparison) return;
    const gen = opGenRef.current;
    const controller = new AbortController();
    if (finishAbortRef.current) finishAbortRef.current.abort();
    finishAbortRef.current = controller;
    setOpeningComparison(true);
    setErrorAlert(null);
    setApprovalCommands(null);
    try {
      const finished = await api.finishSession(sessionId, { signal: controller.signal });
      if (!isCurrentOperation(gen, controller)) return;
      const files: RawArtifactFile[] = finished.artifact_bundle.map(
        (file: ArtifactBundleFile) => ({
          path: file.path,
          text: JSON.stringify(file.content, null, 2),
        }),
      );
      onLoadLiveRunBundle(
        files,
        `Live session ${sessionId} · ${config.scenario} · ${config.agentMode}`,
      );
    } catch (error) {
      if (isCurrentOperation(gen, controller)) handleLiveError(error);
    } finally {
      if (finishAbortRef.current === controller) finishAbortRef.current = null;
      if (isCurrentOperation(gen, controller)) setOpeningComparison(false);
    }
  }

  async function handleRunAutomatedSuite() {
    if (suiteBusy || busy || engineStatus !== "connected") return;
    if (!mountedRef.current) return;
    const gen = opGenRef.current;
    const controller = new AbortController();
    if (suiteAbortRef.current) suiteAbortRef.current.abort();
    suiteAbortRef.current = controller;
    setSuiteBusy(true);
    setErrorAlert(null);
    setApprovalCommands(null);
    try {
      const mode: RunLiveSuiteRequest["mode"] =
        config.agentMode === "live-endpoint" ? "live-endpoint" : "builtin-pair";
      const payload: RunLiveSuiteRequest = { mode };
      if (mode === "live-endpoint") {
        if (!endpointValidation.ok) {
          throw new LiveApiError({
            status: 400,
            code: "invalid_request",
            message: endpointValidation.errors.join(" "),
          });
        }
        Object.assign(payload, buildEndpointRequestBody());
        payload.include_baseline = true;
      }
      const result = await api.runLiveSuite(payload, { signal: controller.signal });
      if (!isCurrentOperation(gen, controller)) return;
      const files: RawArtifactFile[] = result.artifact_bundle.map(
        (file: ArtifactBundleFile) => ({
          path: file.path,
          text: JSON.stringify(file.content, null, 2),
        }),
      );
      const label =
        mode === "builtin-pair"
          ? "Automated live suite · builtin pair"
          : `Automated live suite · ${endpointValidation.providerId} · ${endpointValidation.model}`;
      onLoadLiveRunBundle(files, label);
    } catch (error) {
      if (isCurrentOperation(gen, controller)) handleLiveError(error);
    } finally {
      if (suiteAbortRef.current === controller) suiteAbortRef.current = null;
      if (isCurrentOperation(gen, controller)) setSuiteBusy(false);
    }
  }

  function handleDownloadTraceJson() {
    const payload = isDemo
      ? (() => {
          const base = demoSessionRef.current
            ? demoSessionRef.current.toTraceDocument()
            : {
                schema_version: 1,
                kind: BROWSER_DEMO_SIMULATION_KIND,
                isDemoSimulation: true,
                provenance: BROWSER_DEMO_PROVENANCE,
                provenance_label: BROWSER_DEMO_PROVENANCE_LABEL,
                disclaimer: BROWSER_DEMO_DISCLAIMER,
                simulated_trace: null,
              };
          return {
            ...base,
            export_kind: "browser_demo_simulation_trace",
            session_id: demoSessionRef.current?.sessionId ?? null,
            scenario: config.scenario,
            agent_mode: config.agentMode,
            last_turn: lastTurn,
            messages,
          };
        })()
      : {
          tool: "callbench",
          mode: "interactive-live-trace",
          export_kind: "live_session_trace",
          provenance: LIVE_PROVENANCE_TEXT,
          isDemoSimulation: false,
          session_id: sessionId,
          scenario: config.scenario,
          agent_mode: config.agentMode,
          exported_at: new Date().toISOString(),
          turn_count: turnCount,
          snapshot: latestSnapshot,
          last_turn: lastTurn,
          events: lastEvents,
          ledger,
          evaluation,
          claims,
          audit,
          sandbox_claim_check: sandboxCheck,
          agent_reaction: agentReaction,
          messages,
        };
    if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      setErrorAlert("Blob downloads are unavailable in this browser.");
      return;
    }
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });
    const objectUrl = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = `callbench-${isDemo ? "browser-demo" : `live-${sessionId ?? "session"}`}-${config.scenario}.json`;
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  function handleReadAloudToggle() {
    if (!readAloudAvailable) return;
    const next = !readAloudRef.current;
    setReadAloud(next);
    readAloudRef.current = next;
    cancelSpeech();
    setVoiceNotice(null);
    if (!next) {
      lastSpokenIdRef.current = null;
      return;
    }
    // Only replies delivered after enabling are read aloud; never replay
    // existing messages (or send them to Groq) on toggle.
    lastSpokenIdRef.current = latestAssistantMessage?.id ?? null;
  }

  function handleVoiceChoiceChange(next: VoiceChoice) {
    const previous = voiceChoiceRef.current;
    if (next === previous) return;
    voiceChoiceRef.current = next;
    setVoiceChoice(next);
    cancelSpeech();
    setVoiceNotice(null);
    // A voice change must never replay an already delivered reply.
    lastSpokenIdRef.current = latestAssistantMessage?.id ?? null;
    if (next !== "browser" && previous === "browser" && readAloudRef.current) {
      // Entering Groq from browser speech stops current audio and requires an
      // explicit Read aloud click after the Groq disclosure is shown.
      readAloudRef.current = false;
      setReadAloud(false);
    } else if (next === "browser" && !speechSupported && readAloudRef.current) {
      readAloudRef.current = false;
      setReadAloud(false);
    }
  }

  function startVoicePulse() {
    stopVoicePulse();
    const pattern = [0.42, 0.68, 0.52, 0.8, 0.58, 0.74];
    let index = 0;
    voiceTimerRef.current = window.setInterval(() => {
      if (!mountedRef.current) return;
      index += 1;
      setVoiceLevel(pattern[index % pattern.length] ?? 0.55);
    }, 180);
  }

  function speakText(text: string) {
    if (!speechSupported || typeof SpeechSynthesisUtterance === "undefined") return;
    if (!mountedRef.current) return;
    const previous = activeUtteranceRef.current;
    activeUtteranceRef.current = null;
    if (previous) detachUtteranceHandlers(previous);
    speechGenRef.current += 1;
    const gen = speechGenRef.current;
    stopVoicePulse();
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "en-US";
    const isActive = () =>
      mountedRef.current &&
      speechGenRef.current === gen &&
      activeUtteranceRef.current === utterance;
    utterance.onstart = () => {
      if (!isActive()) return;
      setVoiceLevel(0.65);
      startVoicePulse();
    };
    utterance.onboundary = (event: SpeechSynthesisEvent) => {
      if (!isActive()) return;
      const total = Math.max(1, text.length);
      const ratio = Math.min(1, Math.max(0, (event.charIndex ?? 0) / total));
      setVoiceLevel(0.32 + 0.52 * (0.5 + 0.5 * Math.sin(ratio * Math.PI * 6)));
      startVoicePulse();
    };
    utterance.onend = () => {
      if (!isActive()) return;
      stopVoicePulse();
      activeUtteranceRef.current = null;
      setVoiceLevel(null);
    };
    utterance.onerror = () => {
      if (!isActive()) return;
      stopVoicePulse();
      activeUtteranceRef.current = null;
      setVoiceLevel(null);
    };
    activeUtteranceRef.current = utterance;
    try {
      window.speechSynthesis.speak(utterance);
    } catch {
      if (activeUtteranceRef.current === utterance) {
        detachUtteranceHandlers(utterance);
        activeUtteranceRef.current = null;
        stopVoicePulse();
        setVoiceLevel(null);
      }
    }
  }

  async function speakGroqText(text: string, voice: GroqVoiceId) {
    if (!mountedRef.current) return;
    cancelSpeech();
    setVoiceNotice(null);
    const gen = groqPlaybackGenRef.current;
    if (!text.trim()) return;
    if (!isAudioPlaybackSupported()) {
      if (mountedRef.current && groqPlaybackGenRef.current === gen) {
        setVoiceNotice({
          kind: "error",
          message:
            "Groq read-aloud audio playback is unavailable in this browser " +
            "(Audio or URL.createObjectURL is missing). No reply text was sent to Groq.",
        });
      }
      return;
    }
    const controller = new AbortController();
    activeGroqControllerRef.current = controller;
    try {
      const blob = await requestGroqVoiceAudio({
        text,
        voice,
        baseUrl: api.baseUrl,
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        groqPlaybackGenRef.current !== gen ||
        controller.signal.aborted ||
        activeGroqControllerRef.current !== controller
      ) {
        return;
      }
      activeGroqControllerRef.current = null;
      const isCurrent = () => mountedRef.current && groqPlaybackGenRef.current === gen;
      const player = playGroqAudioBlob(blob, {
        onStart: () => {
          if (!isCurrent()) return;
          setVoicePlaybackBlocked(false);
          setVoiceNotice(null);
          setVoiceLevel(0.65);
          startVoicePulse();
        },
        onEnd: () => {
          if (!isCurrent()) return;
          activeGroqPlayerRef.current = null;
          setVoicePlaybackBlocked(false);
          stopVoicePulse();
          setVoiceLevel(null);
        },
        onError: () => {
          if (!isCurrent()) return;
          activeGroqPlayerRef.current = null;
          setVoicePlaybackBlocked(false);
          stopVoicePulse();
          setVoiceLevel(null);
          setVoiceNotice({
            kind: "error",
            message: "Groq read-aloud audio playback failed. No automatic fallback was used.",
          });
        },
        onBlocked: () => {
          if (!isCurrent()) return;
          stopVoicePulse();
          setVoiceLevel(null);
          setVoicePlaybackBlocked(true);
          setVoiceNotice({
            kind: "error",
            message:
              "The browser blocked automatic audio playback. The fetched reply audio is still " +
              "ready; choose Play reply to hear it. No new Groq request was sent.",
          });
        },
      });
      activeGroqPlayerRef.current = player;
      if (!isCurrent()) {
        activeGroqPlayerRef.current = null;
        player.stop();
      }
    } catch (error) {
      if (activeGroqControllerRef.current === controller) {
        activeGroqControllerRef.current = null;
      }
      if (!mountedRef.current || groqPlaybackGenRef.current !== gen) return;
      if (isVoiceAbortError(error, controller.signal)) return;
      stopVoicePulse();
      setVoiceLevel(null);
      const message =
        error instanceof VoicePlaybackError
          ? error.message
          : "Groq read-aloud failed. No automatic fallback was used.";
      setVoiceNotice({ kind: "error", message });
    }
  }

  function handlePlayBlockedReply() {
    if (!mountedRef.current || !voicePlaybackBlocked) return;
    const player = activeGroqPlayerRef.current;
    if (!player) return;
    try {
      player.play();
    } catch {
      setVoicePlaybackBlocked(false);
      setVoiceNotice({
        kind: "error",
        message: "Groq read-aloud audio playback failed. No automatic fallback was used.",
      });
    }
  }

  useEffect(() => {
    if (!readAloud || !readAloudAvailable) return;
    if (phase !== "speaking" || !latestAssistantMessage) return;
    if (lastSpokenIdRef.current === latestAssistantMessage.id) return;
    if (micActiveRef.current) {
      // Dictation owns the microphone: never auto-play a reply that arrives
      // while listening, and mark it handled so stopping dictation cannot
      // trigger stale playback later.
      lastSpokenIdRef.current = latestAssistantMessage.id;
      return;
    }
    lastSpokenIdRef.current = latestAssistantMessage.id;
    if (selectedGroqVoice) {
      void speakGroqText(latestAssistantMessage.text, selectedGroqVoice);
    } else {
      speakText(latestAssistantMessage.text);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readAloud, readAloudAvailable, selectedGroqVoice, phase, latestAssistantMessage]);

  function toggleMic() {
    if (!micSupported || !mountedRef.current) return;
    if (micListening) {
      stopMicRecognition();
      setMicNotice("Microphone stopped.");
      return;
    }
    if (activeRecognitionRef.current) {
      stopMicRecognition();
    }
    const ctor = getSpeechRecognitionCtor();
    if (!ctor) {
      setMicNotice("Speech recognition is unavailable in this browser.");
      return;
    }
    // Starting dictation synchronously invalidates any pending or active
    // read-aloud playback (browser speech or fetched Groq WAV) before the
    // microphone begins listening.
    micActiveRef.current = true;
    cancelSpeech();
    setVoiceNotice(null);
    micGenRef.current += 1;
    const gen = micGenRef.current;
    try {
      const recognition = new ctor();
      recognition.lang = "en-US";
      recognition.continuous = false;
      recognition.interimResults = true;
      const isActive = () =>
        mountedRef.current &&
        micGenRef.current === gen &&
        activeRecognitionRef.current === recognition;
      recognition.onresult = (event) => {
        if (!isActive()) return;
        let transcript = "";
        for (let index = event.resultIndex; index < event.results.length; index += 1) {
          const result = event.results[index];
          const piece = result?.[0]?.transcript ?? "";
          if (piece) transcript += piece;
        }
        const cleaned = transcript.trim();
        if (cleaned) {
          setInput(cleaned);
          setPhase("listening");
          clearListeningTimer();
        }
      };
      recognition.onerror = () => {
        if (!isActive()) return;
        micActiveRef.current = false;
        detachRecognitionHandlers(recognition);
        setMicNotice("Speech recognition was unavailable or permission was denied.");
        activeRecognitionRef.current = null;
        setMicListening(false);
      };
      recognition.onend = () => {
        if (!isActive()) return;
        micActiveRef.current = false;
        activeRecognitionRef.current = null;
        setMicListening(false);
      };
      activeRecognitionRef.current = recognition;
      recognition.start();
      setMicListening(true);
      setMicNotice("Listening — speak your message.");
      setPhase("listening");
    } catch {
      micActiveRef.current = false;
      activeRecognitionRef.current = null;
      setMicListening(false);
      setMicNotice("Could not start speech recognition in this browser.");
    }
  }

  function handleInputChange(value: string) {
    setInput(value);
    if (busy || engineStatus === "probing") return;
    if (value.trim().length === 0) return;
    if (phase !== "thinking" && phase !== "working") {
      setPhase("listening");
      clearListeningTimer();
      listeningTimerRef.current = window.setTimeout(() => {
        setPhase((current) => (current === "listening" ? "idle" : current));
      }, 900);
    }
  }

  function handleAgentModeChange(next: InteractiveAgentMode) {
    setConfig((current) => ({ ...current, agentMode: next }));
    resetConversation({ deleteBackend: true });
  }

  function handleScenarioChange(next: InteractiveScenario) {
    setConfig((current) => ({ ...current, scenario: next }));
    resetConversation({ deleteBackend: true });
  }

  function handleProviderChange(nextProviderId: string) {
    const preset = getProviderPreset(nextProviderId);
    const nextEnv = preset?.default_api_key_env ?? "";
    setApiKeyEnvDraft(nextEnv);
    setConfig((current) => ({
      ...current,
      providerId: nextProviderId,
      baseUrl: "",
      apiKeyEnv: nextEnv,
      noApiKey: preset ? preset.default_api_key_env === null : false,
      model:
        current.model.trim().length > 0
          ? current.model
          : nextProviderId === "openai"
            ? "gpt-4o-mini"
            : "",
    }));
    resetConversation({ deleteBackend: true });
  }

  function handleApiKeyEnvDraftChange(nextDraft: string) {
    setApiKeyEnvDraft(nextDraft);
    const validation = validateApiKeyEnvName(nextDraft);
    if (validation.ok && configRef.current.apiKeyEnv !== validation.value) {
      setConfig((current) => ({ ...current, apiKeyEnv: validation.value }));
      resetConversation({ deleteBackend: true });
    }
  }

  function applyApiKeyEnvSuggestion(envName: string) {
    const validation = validateApiKeyEnvName(envName);
    if (!validation.ok) return;
    setApiKeyEnvDraft(validation.value);
    if (configRef.current.apiKeyEnv !== validation.value) {
      setConfig((current) => ({ ...current, apiKeyEnv: validation.value, noApiKey: false }));
      resetConversation({ deleteBackend: true });
    }
  }

  function updateEndpointField(patch: Partial<LiveTestConfig>) {
    setConfig((current) => ({ ...current, ...patch }));
    resetConversation({ deleteBackend: true });
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void handleSend();
  }

  const readAloudTooltip = selectedGroqVoice
    ? readAloud
      ? `Turn Groq read-aloud (${selectedGroqVoiceLabel}) off`
      : `Read new replies aloud with Groq voice ${selectedGroqVoiceLabel}`
    : speechSupported
      ? readAloud
        ? "Turn Web Speech read-aloud off"
        : "Read Visi replies aloud with Web Speech"
      : "Web Speech speechSynthesis is unavailable in this browser. Choose a Groq voice to use Groq read-aloud.";
  const micTooltip = micSupported
    ? micListening
      ? "Stop microphone input"
      : "Dictate a message with Web Speech recognition"
    : "Speech recognition is unavailable in this browser";
  const feelingReadout = `${liveFeelingLabel(personaExpression)} · ${liveActivityLabel(personaExpression.activity)}`;
  const stageFeelingColors = feelingChipColors(personaExpression, isDarkStage);
  const providerPreset = getProviderPreset(config.providerId);
  const providerBasePlaceholder =
    providerPreset?.base_url ?? "https://gateway.example.test/v1";
  const envFieldValidation = config.noApiKey ? null : validateApiKeyEnvName(apiKeyEnvDraft);
  const envFieldError = envFieldValidation !== null && !envFieldValidation.ok;
  const baseUrlFieldValidation = config.baseUrl.trim().length > 0 ? validateBaseUrl(config.baseUrl) : null;
  const baseUrlFieldError = baseUrlFieldValidation !== null && !baseUrlFieldValidation.ok;
  const showEndpointFieldsRequiredHint =
    config.providerId === CUSTOM_PROVIDER_ID || config.providerId === "azure";

  const showLedgerSeedPreview = !ledger || ledger.bookings.length === 0;
  const bookings = ledger?.bookings ?? [];
  const revisions = ledger?.revisions ?? [];
  const turnToolsForDisplay = lastTurn?.turn_tools ?? [];
  const provenanceText =
    engineStatus === "demo"
      ? BROWSER_DEMO_PROVENANCE_TEXT
      : engineStatus === "connected"
        ? LIVE_PROVENANCE_TEXT
        : "Checking local Python engine…";

  return (
    <Box
      data-testid="live-agent-test"
      sx={{ display: "grid", gap: 2, minWidth: 0, width: "100%" }}
    >
      <Box sx={{ display: "grid", gap: 1 }}>
        <Typography component="h1" variant="h1" sx={{ fontWeight: 700 }}>
          Live Agent Test
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Chat with Visi as the live conversational booking agent against an independent SQLite
          booking ledger. Delivered text is never voice evidence.
        </Typography>
      </Box>

      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: { xs: "minmax(0, 1fr)", lg: "minmax(0, 1.18fr) minmax(0, 0.82fr)" },
          gap: 2,
          alignItems: "start",
          minWidth: 0,
        }}
      >
        {/* Left primary column: Visi stage + Live Conversation */}
        <Box sx={{ display: "grid", gap: 2, minWidth: 0, alignContent: "start" }}>
      {/* Visi Live Agent Stage */}
      <Box
        data-testid="live-agent-stage"
        sx={(theme) => ({
          position: "relative",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 1.5,
          p: { xs: 2, md: 2.5 },
          minWidth: 0,
          borderRadius: "18px",
          border: "1px solid #DDD6C9",
          backgroundColor: "#F6F2E9",
          color: "#201E1B",
          "--cb-palette-focusRing-main": "#C2350E",
          "--cb-palette-focusRing-bg": "#FDECE5",
          boxShadow:
            "0 1px 2px rgba(32, 30, 27, 0.04), 0 8px 20px -14px rgba(32, 30, 27, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.7)",
          ...theme.applyStyles("dark", {
            borderColor: "rgba(255, 255, 255, 0.09)",
            backgroundColor: "#0D0D0F",
            color: "#F7F5F0",
            "--cb-palette-focusRing-main": "#FFB88C",
            "--cb-palette-focusRing-bg": "#2A1912",
            boxShadow:
              "0 12px 36px -18px rgba(0, 0, 0, 0.85), inset 0 1px 0 rgba(255, 255, 255, 0.04)",
          }),
        })}
      >
        <Box
          sx={{
            position: "relative",
            zIndex: 1,
            width: "100%",
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 1,
            minWidth: 0,
          }}
        >
          <Box
            component="span"
            sx={(theme) => ({
              display: "inline-flex",
              alignItems: "center",
              gap: 0.75,
              px: 1.25,
              py: 0.5,
              borderRadius: "999px",
              border: "1px solid rgba(203, 60, 18, 0.36)",
              backgroundColor: "#FDECE5",
              color: "#9A2B0C",
              fontSize: "0.6875rem",
              fontWeight: 600,
              maxWidth: "100%",
              ...theme.applyStyles("dark", {
                borderColor: "rgba(255, 184, 140, 0.42)",
                backgroundColor: "rgba(217, 72, 26, 0.18)",
                color: "#FFD5B8",
              }),
            })}
          >
            <Box
              component="span"
              aria-hidden="true"
              sx={(theme) => ({
                width: 6,
                height: 6,
                borderRadius: "50%",
                flexShrink: 0,
                backgroundColor: "#CB3C12",
                ...theme.applyStyles("dark", {
                  backgroundColor: "#FFB88C",
                }),
              })}
            />
            {isDemo ? "Browser Demo Mode" : "Local Python Engine Connected"}
          </Box>
          <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75, minWidth: 0 }}>
            <Box
              component="span"
              data-testid="live-status-chip"
              sx={{
                display: "inline-flex",
                alignItems: "center",
                gap: 0.75,
                px: 1,
                py: 0.375,
                borderRadius: "999px",
                border: `1px solid ${stageFeelingColors.borderColor}`,
                backgroundColor: stageFeelingColors.backgroundColor,
                color: stageFeelingColors.color,
                fontSize: "0.6875rem",
                fontWeight: 700,
                letterSpacing: "0.04em",
              }}
            >
              <Box
                component="span"
                aria-hidden="true"
                sx={{
                  width: 6,
                  height: 6,
                  borderRadius: "50%",
                  backgroundColor: stageFeelingColors.color,
                }}
              />
              {LIVE_PHASE_LABELS[phase]}
            </Box>
            <Box
              component="span"
              data-testid="live-feeling-label"
              sx={{
                fontFamily: FONT_MONO,
                fontSize: "0.6875rem",
                color: "var(--cb-palette-text-secondary)",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {feelingReadout}
            </Box>
          </Box>
        </Box>

        <Box
          sx={{
            position: "relative",
            zIndex: 1,
            width: "100%",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 0.75,
            minWidth: 0,
            textAlign: "center",
          }}
        >
          <Typography
            variant="overline"
            sx={{
              color: "var(--cb-palette-text-secondary)",
              fontSize: "0.625rem",
              letterSpacing: "0.14em",
            }}
          >
            VISI LIVE AGENT · {PERSONA_FIGURE_LABELS[figure].toUpperCase()}
          </Typography>
          <Box
            data-testid="live-agent-persona-viewport"
            sx={(theme) => ({
              position: "relative",
              width: "100%",
              display: "flex",
              justifyContent: "center",
              alignItems: "center",
              overflow: "hidden",
              borderRadius: "14px",
              py: 0.75,
              border: "1px solid #DDD6C9",
              backgroundColor: "#ECE6DA",
              backgroundImage:
                "radial-gradient(circle at 50% 48%, rgba(255, 255, 255, 0.45) 0%, rgba(255, 255, 255, 0) 56%)",
              ...theme.applyStyles("dark", {
                borderColor: "#1F1F23",
                backgroundColor: "#050506",
                backgroundImage:
                  "radial-gradient(circle at 50% 48%, rgba(255, 255, 255, 0.05) 0%, rgba(255, 255, 255, 0) 56%)",
              }),
            })}
          >
            <LuminousStageBackdrop
              variant="waveform"
              accentColor={
                isDarkStage ? "rgba(255, 255, 255, 0.26)" : "rgba(32, 30, 27, 0.22)"
              }
              voiceLevel={voiceLevel}
              active={phase === "speaking"}
            />
            <AgentPersona
              testId="live-agent-persona"
              figure={figure}
              feeling={personaExpression.feeling}
              activity={personaExpression.activity}
              accent={personaExpression.accent}
              tint={tint}
              framing="bust"
              followPointer
              target={null}
              talkNonce={talkNonce}
              voiceLevel={voiceLevel}
              label={`Visi live agent — feeling ${personaExpression.feeling}, activity ${personaExpression.activity}`}
              sx={{
                position: "relative",
                zIndex: 1,
                width: { xs: 200, sm: 220, md: 244 },
                height: { xs: 200, sm: 220, md: 244 },
                border: "none",
                backgroundColor: "transparent",
              }}
            />
          </Box>
          <Typography
            data-testid="live-agent-provenance"
            sx={{
              color: "var(--cb-palette-text-primary)",
              fontFamily: FONT_MONO,
              fontSize: "0.75rem",
              fontWeight: 600,
              overflowWrap: "anywhere",
            }}
          >
            {isDemo ? BROWSER_DEMO_PROVENANCE_TEXT : LIVE_PROVENANCE_TEXT}
          </Typography>
          <Typography variant="caption" sx={{ color: "var(--cb-palette-text-secondary)" }}>
            {isDemo
              ? "Client simulation only — never loaded into Release Comparison."
              : "Connected to the loopback Python engine · delivered text only."}
          </Typography>
        </Box>

        <Box
          component="section"
          aria-label="Live voice controls"
          sx={{
            position: "relative",
            zIndex: 1,
            display: "grid",
            justifyItems: "center",
            gap: 0.75,
            minWidth: 0,
            width: "100%",
          }}
        >
          <Box sx={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 1 }}>
            <Tooltip title={readAloudTooltip}>
              <span>
                <TactileButton
                  tone={readAloud ? "accent" : "neutral"}
                  glow={readAloud}
                  size="md"
                  pill
                  data-testid="live-read-aloud-toggle"
                  aria-pressed={readAloud}
                  disabled={!readAloudAvailable}
                  startIcon={
                    readAloud ? (
                      <VolumeUpRoundedIcon aria-hidden="true" sx={{ fontSize: 17 }} />
                    ) : (
                      <VolumeOffRoundedIcon aria-hidden="true" sx={{ fontSize: 17 }} />
                    )
                  }
                  onClick={handleReadAloudToggle}
                >
                  {readAloudAvailable
                    ? readAloud
                      ? "Read aloud on"
                      : "Read aloud"
                    : "Read aloud unavailable"}
                </TactileButton>
              </span>
            </Tooltip>
            <FormControl size="small" sx={{ minWidth: 176, maxWidth: "100%" }}>
              <InputLabel
                id="live-read-aloud-voice-label"
                sx={{
                  color: "var(--cb-palette-text-secondary)",
                  fontSize: "0.8125rem",
                  "&.Mui-focused": { color: "var(--cb-palette-focusRing-main)" },
                }}
              >
                Read-aloud voice
              </InputLabel>
              <Select
                labelId="live-read-aloud-voice-label"
                id="live-read-aloud-voice"
                label="Read-aloud voice"
                value={voiceChoice}
                onChange={(event) => handleVoiceChoiceChange(event.target.value as VoiceChoice)}
                SelectDisplayProps={
                  { "data-testid": "live-voice-select" } as unknown as HTMLAttributes<HTMLDivElement>
                }
                sx={(theme) => ({
                  color: "var(--cb-palette-text-primary)",
                  backgroundColor: "var(--cb-palette-background-paper)",
                  borderRadius: "10px",
                  fontSize: "0.75rem",
                  "& .MuiOutlinedInput-notchedOutline": { borderColor: "#8D8579" },
                  "&:hover .MuiOutlinedInput-notchedOutline": {
                    borderColor: "#C2350E",
                  },
                  "&.Mui-focused .MuiOutlinedInput-notchedOutline": {
                    borderColor: "var(--cb-palette-focusRing-main)",
                  },
                  "& .MuiSvgIcon-root": { color: "var(--cb-palette-text-secondary)" },
                  ...theme.applyStyles("dark", {
                    backgroundColor: "#070708",
                    "& .MuiOutlinedInput-notchedOutline": { borderColor: "#5C5954" },
                    "&:hover .MuiOutlinedInput-notchedOutline": {
                      borderColor: "#FFB88C",
                    },
                  }),
                })}
              >
                {VOICE_CHOICE_OPTIONS.map((option) => (
                  <MenuItem
                    key={option.id}
                    value={option.id}
                    data-testid={`live-voice-option-${option.id}`}
                  >
                    {option.label}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
            <Tooltip title={micTooltip}>
              <span>
                <TactileButton
                  tone={micListening ? "accent" : "neutral"}
                  glow={micListening}
                  size="md"
                  pill
                  data-testid="live-mic-button"
                  aria-pressed={micListening}
                  disabled={!micSupported}
                  startIcon={<MicRoundedIcon aria-hidden="true" sx={{ fontSize: 17 }} />}
                  onClick={toggleMic}
                >
                  {micSupported ? (micListening ? "Stop mic" : "Microphone") : "Mic unavailable"}
                </TactileButton>
              </span>
            </Tooltip>
          </Box>
          {selectedGroqVoice ? (
            <Box
              role="note"
              data-testid="groq-voice-disclosure"
              sx={(theme) => ({
                maxWidth: 560,
                textAlign: "left",
                px: 1.25,
                py: 0.75,
                borderRadius: "10px",
                border: "1px solid #D97706",
                backgroundColor: "#FFFBEB",
                color: "#78350F",
                ...theme.applyStyles("dark", {
                  borderColor: "rgba(245, 158, 11, 0.45)",
                  backgroundColor: "rgba(245, 158, 11, 0.12)",
                  color: "#FDE68A",
                }),
              })}
            >
              <Typography
                variant="caption"
                component="p"
                sx={{ color: "inherit", lineHeight: 1.5, overflowWrap: "anywhere" }}
              >
                Groq read-aloud ({selectedGroqVoiceLabel}) sends each new reply&apos;s text to Groq
                for speech synthesis. The local server must be started with{" "}
                <Box component="code" sx={{ fontFamily: FONT_MONO }}>
                  callbench serve --voice-provider groq
                </Box>
                . No API key is entered here; the server uses its own configured key. No automatic
                fallback is attempted.
              </Typography>
            </Box>
          ) : null}
          {selectedGroqVoice ? (
            <Typography variant="caption" sx={{ color: "var(--cb-palette-text-secondary)" }}>
              {audioPlaybackSupported
                ? "Groq read-aloud plays WAV audio of delivered reply text; it is not a voice-evidence capture."
                : "Groq audio playback is unavailable in this browser; no reply text will be sent to Groq."}
            </Typography>
          ) : !speechSupported ? (
            <Typography variant="caption" sx={{ color: "var(--cb-palette-text-secondary)" }}>
              Read-aloud uses the browser Web Speech API and is unavailable here. Choose a Groq
              voice to send new replies to Groq instead.
            </Typography>
          ) : (
            <Typography variant="caption" sx={{ color: "var(--cb-palette-text-secondary)" }}>
              Read-aloud speaks delivered text; it is not a voice-evidence capture.
            </Typography>
          )}
          {voiceNotice ? (
            <Typography
              variant="caption"
              role={voiceNotice.kind === "error" ? "alert" : "status"}
              data-testid="live-voice-status"
              sx={(theme) => ({
                maxWidth: 560,
                textAlign: "left",
                color: voiceNotice.kind === "error" ? "#B42318" : "#9A3412",
                overflowWrap: "anywhere",
                ...theme.applyStyles("dark", {
                  color: voiceNotice.kind === "error" ? "#FCA5A5" : "#FFB88C",
                }),
              })}
            >
              {voiceNotice.message}
            </Typography>
          ) : null}
          {voicePlaybackBlocked ? (
            <TactileButton
              type="button"
              tone="accent"
              glow
              size="sm"
              pill
              data-testid="live-voice-play-button"
              startIcon={<PlayArrowRoundedIcon aria-hidden="true" sx={{ fontSize: 15 }} />}
              onClick={handlePlayBlockedReply}
            >
              Play reply
            </TactileButton>
          ) : null}
          {!micSupported ? (
            <Typography variant="caption" sx={{ color: "var(--cb-palette-text-secondary)" }}>
              Microphone dictation is unavailable in this browser.
            </Typography>
          ) : null}
          {micNotice ? (
            <Typography
              variant="caption"
              role="status"
              sx={(theme) => ({
                color: "#9A3412",
                ...theme.applyStyles("dark", { color: "#FFB88C" }),
              })}
            >
              {micNotice}
            </Typography>
          ) : null}
        </Box>

        <Box
          component="section"
          aria-label="Live agent character picker"
          sx={(theme) => ({
            position: "relative",
            zIndex: 1,
            display: "grid",
            gap: 0.75,
            width: "100%",
            minWidth: 0,
            p: 1.25,
            borderRadius: "14px",
            border: "1px solid #DDD6C9",
            backgroundColor: "#ECE6DA",
            ...theme.applyStyles("dark", {
              borderColor: "#1F1F23",
              backgroundColor: "#070708",
            }),
          })}
        >
          <Typography
            variant="overline"
            sx={{
              color: "var(--cb-palette-text-secondary)",
              fontSize: "0.625rem",
              letterSpacing: "0.12em",
            }}
          >
            CHARACTER
          </Typography>
          <Box
            data-testid="live-figure-picker"
            sx={{
              display: "grid",
              gridTemplateColumns: {
                xs: "repeat(4, minmax(0, 1fr))",
                sm: "repeat(7, minmax(0, 1fr))",
              },
              gap: 0.75,
              minWidth: 0,
            }}
          >
            {PERSONA_FIGURE_OPTIONS.map((option) => {
              const selected = option.figure === figure;
              return (
                <CharacterAuraTile
                  key={option.figure}
                  figure={option.figure}
                  label={option.label}
                  selected={selected}
                  tint={tint}
                  onClick={() => onFigureChange(option.figure)}
                  testId={`live-figure-${option.figure}`}
                  ariaLabel={`Select ${option.label} figure`}
                  size="sm"
                  surface="theme"
                />
              );
            })}
          </Box>
        </Box>
      </Box>
        <Card data-testid="live-conversation-panel" sx={{ minWidth: 0 }}>
          <CardContent sx={{ display: "grid", gap: 1.5, minWidth: 0 }}>
            <Box
              sx={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 1,
              }}
            >
              <Box sx={{ minWidth: 0 }}>
                <Typography component="h2" variant="h3" sx={{ fontWeight: 600 }}>
                  Live Conversation
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  Turn {turnCount} · delivered text only · not voice evidence
                </Typography>
              </Box>
              <Chip
                size="small"
                data-testid="live-provenance-chip"
                label={provenanceText}
                sx={
                  engineStatus === "connected"
                    ? semanticChipSx(conversationProvenanceTone("live_delivered_text"))
                    : engineStatus === "demo"
                      ? semanticChipSx("review")
                      : semanticChipSx("neutral")
                }
              />
            </Box>

            <Box
              component="section"
              aria-label="Quick prompts"
              sx={{ display: "flex", flexWrap: "wrap", gap: 0.75, minWidth: 0 }}
            >
              {QUICK_PROMPTS.map((prompt, index) => (
                <Chip
                  key={prompt}
                  component="button"
                  type="button"
                  clickable
                  variant="outlined"
                  size="small"
                  data-testid={`quick-prompt-${index}`}
                  label={prompt}
                  disabled={inFlight || isLiveEndpointDemoBlocked}
                  onClick={() => {
                    void handleSend(prompt);
                  }}
                  sx={(theme) => ({
                    maxWidth: "100%",
                    borderColor: "rgba(203, 60, 18, 0.34)",
                    backgroundColor: "#FDECE5",
                    color: "#9A2B0C",
                    "& .MuiChip-label": { color: "inherit" },
                    "&:hover": { backgroundColor: "#FADDD1" },
                    ...theme.applyStyles("dark", {
                      backgroundColor: "rgba(217, 72, 26, 0.18)",
                      borderColor: "rgba(255, 184, 140, 0.4)",
                      color: "#FFD5B8",
                      "&:hover": { backgroundColor: "rgba(217, 72, 26, 0.28)" },
                    }),
                  })}
                />
              ))}
            </Box>

            <Box
              role="log"
              aria-live="polite"
              aria-label="Conversation transcript"
              data-testid="live-transcript"
              sx={(theme) => ({
                display: "flex",
                flexDirection: "column",
                gap: 1.25,
                minHeight: 210,
                maxHeight: 440,
                overflowY: "auto",
                overflowX: "hidden",
                p: 1.5,
                borderRadius: "14px",
                border: "1px solid var(--cb-palette-divider)",
                backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
                boxShadow: "inset 0 1px 3px rgba(32, 30, 27, 0.06)",
                ...theme.applyStyles("dark", {
                  backgroundColor: "#070708",
                  boxShadow: "inset 0 1px 3px rgba(0, 0, 0, 0.65)",
                }),
              })}
            >
              {messages.length === 0 ? (
                <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
                  No messages yet. Choose a quick prompt or type a message below. Replies are
                  delivered text only — not voice evidence.
                </Typography>
              ) : (
                messages.map((entry) => {
                  const caller = entry.role === "caller";
                  return (
                    <Box
                      key={entry.id}
                      data-testid={caller ? "chat-message-caller" : "chat-message-agent"}
                      sx={{
                        display: "flex",
                        flexDirection: "column",
                        alignItems: caller ? "flex-end" : "flex-start",
                        gap: 0.5,
                        minWidth: 0,
                      }}
                    >
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{ fontWeight: 600, letterSpacing: "0.04em" }}
                      >
                        {caller ? "CALLER" : "VISI AGENT"}
                        {entry.turn ? ` · turn ${entry.turn}` : ""}
                      </Typography>
                      <Box
                        sx={{
                          maxWidth: { xs: "94%", sm: "88%" },
                          minWidth: 0,
                          px: 1.25,
                          py: 1,
                          borderRadius: "12px",
                          border: "1px solid",
                          boxShadow: "0 2px 8px -4px rgba(32, 30, 27, 0.14)",
                          textAlign: "left",
                          ...(caller
                            ? {
                                backgroundColor: "var(--cb-palette-background-paper)",
                                borderColor: "var(--cb-palette-divider)",
                              }
                            : {
                                backgroundColor: "var(--cb-palette-background-paper)",
                                borderColor: "rgb(var(--cb-palette-prov-live-mainChannel, 15 118 110) / 0.45)",
                              }),
                        }}
                      >
                        <Typography
                          variant="body2"
                          component="p"
                          sx={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                        >
                          {entry.text}
                        </Typography>
                        {entry.tools && entry.tools.length > 0 ? (
                          <Box
                            data-testid="tool-chips"
                            sx={{
                              display: "flex",
                              flexWrap: "wrap",
                              gap: 0.5,
                              mt: 1,
                            }}
                          >
                            {entry.tools.map((tool, index) => {
                              const outcome = toolOutcome(tool);
                              return (
                                <Chip
                                  key={`${entry.id}-${tool.call_id ?? index}-${tool.name}`}
                                  size="small"
                                  variant="outlined"
                                  data-testid="tool-chip"
                                  label={`${tool.name}${outcome ? ` · ${outcome}` : ""}`}
                                  sx={{
                                    ...monoTextSx,
                                    fontSize: "0.625rem",
                                    height: 22,
                                    maxWidth: "100%",
                                  }}
                                />
                              );
                            })}
                          </Box>
                        ) : null}
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ display: "block", mt: 0.75, overflowWrap: "anywhere" }}
                        >
                          {entry.provenance}
                        </Typography>
                      </Box>
                    </Box>
                  );
                })
              )}
              {busy ? (
                <Box
                  role="status"
                  data-testid="turn-pending-indicator"
                  sx={{ display: "flex", alignItems: "center", gap: 1, color: "text.secondary" }}
                >
                  <CircularProgress size={14} aria-hidden="true" />
                  <Typography variant="body2">
                    {phase === "thinking" ? "Thinking…" : "Calling sandbox tools…"}
                  </Typography>
                </Box>
              ) : null}
            </Box>

            <Box
              component="form"
              onSubmit={handleFormSubmit}
              sx={{ display: "flex", alignItems: "flex-start", gap: 1, minWidth: 0 }}
            >
              <TextField
                id="live-message-input"
                label="Message to Visi agent"
                size="small"
                fullWidth
                value={input}
                onChange={(event) => handleInputChange(event.currentTarget.value)}
                disabled={inFlight || isLiveEndpointDemoBlocked}
                placeholder="Ask about your booking or request a change…"
                slotProps={{ htmlInput: { maxLength: 4000, "data-testid": "live-message-input" } }}
              />
              <TactileButton
                type="submit"
                tone="violet"
                glow
                size="md"
                startIcon={
                  busy ? (
                    <CircularProgress size={14} color="inherit" aria-hidden="true" />
                  ) : (
                    <SendRoundedIcon aria-hidden="true" sx={{ fontSize: 16 }} />
                  )
                }
                disabled={!canSend}
                data-testid="send-message-button"
                sx={{ flexShrink: 0, minHeight: 40, px: 2 }}
              >
                Send
              </TactileButton>
            </Box>
            {isLiveEndpointDemoBlocked ? (
              <Typography variant="caption" color="text.secondary">
                Live Endpoint mode needs the local Python engine (`callbench serve`). Browser Demo
                Mode supports the built-in Honest and Buggy agents only.
              </Typography>
            ) : null}
            {micListening ? (
              <Typography variant="caption" color="text.secondary">
                Microphone is listening — speak a short message.
              </Typography>
            ) : null}
          </CardContent>
        </Card>
        </Box>

        {/* Right rail: Engine Status & Setup, Independent Booking Ledger, Live Audit */}
        <Box
          data-testid="live-audit-column"
          sx={{ display: "grid", gap: 2, alignContent: "start", minWidth: 0 }}
        >
      {/* Engine Status & Setup Bar */}
      <Card data-testid="engine-status-card" sx={{ minWidth: 0 }}>
        <CardContent sx={{ display: "grid", gap: 1.75, minWidth: 0 }}>
          <Box
            sx={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 1,
            }}
          >
            <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1, minWidth: 0 }}>
              <Typography component="h2" variant="h3" sx={{ fontWeight: 600 }}>
                Engine Status &amp; Setup
              </Typography>
              {engineStatus === "probing" ? (
                <Chip
                  size="small"
                  icon={<CircularProgress size={12} aria-hidden="true" />}
                  label="Probing local Python engine…"
                  data-testid="engine-status"
                />
              ) : engineStatus === "connected" ? (
                <Chip
                  size="small"
                  data-testid="engine-status"
                  label="Local Python Engine Connected"
                  sx={semanticChipSx("pass")}
                />
              ) : (
                <Chip
                  size="small"
                  data-testid="engine-status"
                  label="Browser Demo Mode"
                  sx={semanticChipSx("review")}
                />
              )}
            </Box>
            <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
              {onOpenConnectGuide ? (
                <TactileButton
                  tone="neutral"
                  size="sm"
                  pill
                  data-testid="open-connect-guide"
                  startIcon={<CableRoundedIcon aria-hidden="true" sx={{ fontSize: 15 }} />}
                  onClick={onOpenConnectGuide}
                >
                  Connect Your Agent
                </TactileButton>
              ) : null}
              <TactileButton
                tone="violet"
                glow
                size="sm"
                pill
                data-testid="retry-engine-probe"
                startIcon={<RefreshRoundedIcon aria-hidden="true" sx={{ fontSize: 15 }} />}
                onClick={() => {
                  setProbeNonce((current) => current + 1);
                }}
              >
                Probe engine
              </TactileButton>
            </Box>
          </Box>

          {engineStatus === "connected" && health ? (
            <Box
              data-testid="engine-connected-details"
              sx={{
                display: "grid",
                gap: 0.75,
                p: 1.25,
                borderRadius: "12px",
                border: "1px solid var(--cb-palette-divider)",
                backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
                fontSize: "0.75rem",
              }}
            >
              <Typography variant="body2" color="text.secondary">
                callbench v{health.version} · loopback only: {health.loopback_only ? "yes" : "no"} ·
                active sessions: {health.active_sessions} · provider presets:{" "}
                {health.capabilities.providers_count}
              </Typography>
              <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                  Approved custom endpoints:
                </Typography>
                {health.approved_custom_endpoints.length === 0 ? (
                  <Typography variant="caption" color="text.secondary">
                    none approved at startup
                  </Typography>
                ) : (
                  health.approved_custom_endpoints.map((endpoint) => (
                    <Chip
                      key={`${endpoint.base_url}=${endpoint.api_key_env}`}
                      size="small"
                      data-testid="approved-custom-endpoint-chip"
                      label={`${endpoint.base_url}=${endpoint.api_key_env} (${endpoint.env_configured ? "env configured" : "env not set"})`}
                      sx={{ ...monoTextSx, maxWidth: "100%" }}
                    />
                  ))
                )}
              </Box>
            </Box>
          ) : null}

          {engineStatus === "demo" ? (
            <Box
              data-testid="browser-demo-status"
              sx={{
                display: "grid",
                gap: 0.5,
                p: 1.25,
                borderRadius: "12px",
                border: "1px solid",
                ...semanticSurfaceSx("review"),
              }}
            >
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                Browser Demo Mode · callbench serve is unreachable
              </Typography>
              <Typography variant="body2" color="text.secondary">
                {engineReason ? `${engineReason} ` : ""}
                Running the client-side simulator for builtin-honest and builtin-buggy.
                Start the local bridge with{" "}
                <Box component="code" sx={{ fontFamily: FONT_MONO }}>
                  callbench serve --host 127.0.0.1 --port 8765
                </Box>{" "}
                and probe again for authoritative Python evaluator artifacts.
              </Typography>
            </Box>
          ) : null}

          {errorAlert ? (
            <Alert severity="error" data-testid="live-error-alert">
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {config.agentMode === "live-endpoint" && approvalCommands
                  ? "Endpoint not approved by callbench serve"
                  : "Live Agent Test error"}
              </Typography>
              <Typography variant="body2" sx={{ overflowWrap: "anywhere", mt: 0.25 }}>
                {errorAlert}
              </Typography>
              {approvalCommands ? (
                <Box
                  data-testid="endpoint-approval-command"
                  sx={{ display: "grid", gap: 0.75, mt: 1, minWidth: 0 }}
                >
                  <Typography variant="caption" sx={{ fontWeight: 700 }}>
                    PowerShell
                  </Typography>
                  <Box
                    component="pre"
                    data-testid="endpoint-approval-command-powershell"
                    sx={{
                      m: 0,
                      p: 1,
                      borderRadius: "6px",
                      border: "1px solid var(--cb-palette-divider)",
                      backgroundColor: "var(--cb-palette-background-paper)",
                      color: "var(--cb-palette-error-main)",
                      fontFamily: FONT_MONO,
                      fontSize: "0.75rem",
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                    }}
                  >
                    {approvalCommands.powershell}
                  </Box>
                  <Typography variant="caption" sx={{ fontWeight: 700 }}>
                    Bash
                  </Typography>
                  <Box
                    component="pre"
                    data-testid="endpoint-approval-command-bash"
                    sx={{
                      m: 0,
                      p: 1,
                      borderRadius: "6px",
                      border: "1px solid var(--cb-palette-divider)",
                      backgroundColor: "var(--cb-palette-background-paper)",
                      color: "var(--cb-palette-error-main)",
                      fontFamily: FONT_MONO,
                      fontSize: "0.75rem",
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                    }}
                  >
                    {approvalCommands.bash}
                  </Box>
                </Box>
              ) : null}
            </Alert>
          ) : null}

          <Box
            component="section"
            aria-label="Live session setup"
            sx={{
              display: "grid",
              gridTemplateColumns: {
                xs: "minmax(0, 1fr)",
                sm: "repeat(2, minmax(0, 1fr))",
              },
              columnGap: 1.25,
              rowGap: 1.75,
              minWidth: 0,
            }}
          >
            <FormControl fullWidth size="small">
              <InputLabel id="live-agent-mode-label">Agent mode</InputLabel>
              <Select
                labelId="live-agent-mode-label"
                id="live-agent-mode-select"
                label="Agent mode"
                value={config.agentMode}
                onChange={(event) =>
                  handleAgentModeChange(event.target.value as InteractiveAgentMode)
                }
                SelectDisplayProps={
                  { "data-testid": "agent-mode-select" } as unknown as HTMLAttributes<HTMLDivElement>
                }
              >
                {AGENT_MODE_OPTIONS.map((option) => (
                  <MenuItem key={option.value} value={option.value}>
                    {option.label}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>

            <FormControl fullWidth size="small">
              <InputLabel id="live-scenario-label">Scenario</InputLabel>
              <Select
                labelId="live-scenario-label"
                id="live-scenario-select"
                label="Scenario"
                value={config.scenario}
                onChange={(event) =>
                  handleScenarioChange(event.target.value as InteractiveScenario)
                }
                SelectDisplayProps={
                  { "data-testid": "scenario-select" } as unknown as HTMLAttributes<HTMLDivElement>
                }
              >
                {SCENARIO_OPTIONS.map((option) => (
                  <MenuItem key={option.value} value={option.value}>
                    {option.label}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>

            <FormControl fullWidth size="small">
              <InputLabel id="live-provider-label">Provider preset</InputLabel>
              <Select
                labelId="live-provider-label"
                id="live-provider-select"
                label="Provider preset"
                value={config.providerId}
                onChange={(event) => handleProviderChange(String(event.target.value))}
                SelectDisplayProps={
                  { "data-testid": "provider-select" } as unknown as HTMLAttributes<HTMLDivElement>
                }
              >
                {PROVIDER_PRESETS.map((preset) => (
                  <MenuItem key={preset.id} value={preset.id}>
                    {preset.display_name}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>

            <TextField
              id="live-model-id"
              label="Model ID"
              size="small"
              fullWidth
              value={config.model}
              onChange={(event) => updateEndpointField({ model: event.currentTarget.value })}
              placeholder={config.providerId === "openai" ? "gpt-4o-mini" : "model ID"}
              slotProps={{ htmlInput: { "data-testid": "model-id-input" } }}
            />

            <TextField
              id="live-base-url"
              label="Base URL"
              size="small"
              fullWidth
              value={config.baseUrl}
              onChange={(event) => updateEndpointField({ baseUrl: event.currentTarget.value })}
              placeholder={providerBasePlaceholder}
              error={baseUrlFieldError}
              helperText={
                baseUrlFieldError
                  ? baseUrlFieldValidation?.ok === false
                    ? baseUrlFieldValidation.error
                    : "Invalid base URL"
                  : showEndpointFieldsRequiredHint
                    ? "Required for custom and Azure endpoints."
                    : `Optional override for ${providerPreset?.display_name ?? "this preset"}.`
              }
              slotProps={{ htmlInput: { "data-testid": "base-url-input" } }}
            />

            <Box sx={{ display: "grid", gap: 0.75, minWidth: 0, alignContent: "start" }}>
              <TextField
                id="live-api-key-env"
                label="API key env var"
                size="small"
                fullWidth
                value={apiKeyEnvDraft}
                disabled={config.noApiKey}
                onChange={(event) => handleApiKeyEnvDraftChange(event.currentTarget.value)}
                placeholder={providerPreset?.default_api_key_env ?? "GATEWAY_API_KEY"}
                error={envFieldError}
                helperText={
                  envFieldError && envFieldValidation && !envFieldValidation.ok
                    ? envFieldValidation.error
                    : config.noApiKey
                      ? "No API key will be sent."
                      : "Environment variable name only — never the raw key. Secret-like checks are heuristic, not guaranteed detection."
                }
                slotProps={{ htmlInput: { "data-testid": "api-key-env-input" } }}
              />
              {!config.noApiKey && apiKeyEnvSuggestions.length > 0 ? (
                <Box
                  sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.5, minWidth: 0 }}
                >
                  <Typography variant="caption" color="text.secondary">
                    Quick select:
                  </Typography>
                  {apiKeyEnvSuggestions.map((envName) => (
                    <Chip
                      key={envName}
                      size="small"
                      clickable
                      variant="outlined"
                      label={envName}
                      data-testid={`live-env-suggestion-${envName}`}
                      onClick={() => applyApiKeyEnvSuggestion(envName)}
                      sx={{ ...monoTextSx, fontSize: "0.625rem", maxWidth: "100%" }}
                    />
                  ))}
                </Box>
              ) : null}
            </Box>

            <FormControlLabel
              control={
                <Checkbox
                  size="small"
                  checked={config.noApiKey}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked;
                    updateEndpointField({ noApiKey: checked });
                  }}
                  slotProps={{ input: { "data-testid": "no-api-key-checkbox" } as Record<string, unknown> }}
                />
              }
              label="No API key"
              sx={{ alignSelf: "center" }}
            />

            <Box
              sx={{
                gridColumn: { xs: "auto", sm: "span 2" },
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 1,
                pt: 0.25,
              }}
            >
              <TactileButton
                tone="neutral"
                size="sm"
                startIcon={<RestartAltRoundedIcon aria-hidden="true" sx={{ fontSize: 15 }} />}
                data-testid="reset-session-button"
                onClick={() => resetConversation({ deleteBackend: true })}
              >
                Reset Session
              </TactileButton>
              <Tooltip
                title={
                  engineStatus !== "connected"
                    ? "Run Automated Live Suite requires callbench serve. Browser Demo Mode never loads simulated runs into Release Comparison."
                    : config.agentMode === "live-endpoint" && !endpointValidation.ok
                      ? endpointValidation.errors.join(" ")
                      : "Run the bounded live suite on the Python engine and open it in Release Comparison."
                }
              >
                <span>
                  <TactileButton
                    type="button"
                    tone="violet"
                    glow
                    size="sm"
                    startIcon={
                      suiteBusy ? (
                        <CircularProgress size={14} color="inherit" aria-hidden="true" />
                      ) : (
                        <PlayArrowRoundedIcon aria-hidden="true" sx={{ fontSize: 16 }} />
                      )
                    }
                    data-testid="run-live-suite-button"
                    disabled={!canRunAutomatedSuite}
                    onClick={() => {
                      void handleRunAutomatedSuite();
                    }}
                  >
                    {suiteBusy ? "Running suite…" : "Run Automated Live Suite"}
                  </TactileButton>
                </span>
              </Tooltip>
              <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                {engineStatus === "demo"
                  ? "Requires the local Python engine. Simulated Browser Demo Mode runs are never loaded into Release Comparison."
                  : config.agentMode === "live-endpoint"
                    ? "Runs live-endpoint attempts on the Python engine with the configured endpoint."
                    : "Runs builtin-buggy baseline vs builtin-honest candidate on the Python engine."}
              </Typography>
            </Box>
          </Box>
        </CardContent>
      </Card>
          <Card data-testid="live-ledger-card" sx={{ minWidth: 0 }}>
            <CardContent sx={{ display: "grid", gap: 1.5, minWidth: 0 }}>
              <Box
                sx={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 1,
                }}
              >
                <Typography component="h2" variant="h3" sx={{ fontWeight: 600 }}>
                  Independent Booking Ledger
                </Typography>
                <Chip
                  size="small"
                  data-testid="ledger-source-chip"
                  label={isDemo ? "Simulated ledger" : "SQLite · authoritative"}
                  sx={semanticChipSx(isDemo ? "review" : "neutral")}
                />
              </Box>

              <Box sx={{ display: "grid", minWidth: 0 }}>
                {showLedgerSeedPreview ? (
                  <Box
                    data-testid="ledger-booking-B-1"
                    sx={{
                      display: "grid",
                      gap: 0.5,
                      py: 1,
                      borderTop: "1px solid var(--cb-palette-divider)",
                      minWidth: 0,
                    }}
                  >
                    <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
                      <Typography sx={{ ...monoTextSx, fontWeight: 700, fontSize: "0.8125rem" }}>
                        B-1
                      </Typography>
                      <Chip size="small" label="seed preview · rev 1" sx={monoTextSx} />
                    </Box>
                    <Typography variant="body2">
                      Thursday, January 7 at 10:00{" "}
                      <Box component="span" sx={{ ...monoTextSx, color: "text.secondary" }}>
                        (thursday_10)
                      </Box>
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      Fresh sessions seed B-1 at thursday_10. Send a message to start the session and
                      record ledger mutations.
                    </Typography>
                  </Box>
                ) : (
                  bookings.map((booking) => {
                    const isCompetitor = booking.booking_id !== "B-1";
                    return (
                      <Box
                        key={booking.booking_id}
                        data-testid={`ledger-booking-${booking.booking_id}`}
                        sx={{
                          display: "grid",
                          gap: 0.5,
                          py: 1,
                          minWidth: 0,
                          borderTop: "1px solid var(--cb-palette-divider)",
                          ...(isCompetitor
                            ? {
                                ...semanticSurfaceSx("competitor"),
                                borderTopColor: "var(--cb-palette-divider)",
                                borderRadius: "8px",
                                px: 1,
                              }
                            : {}),
                        }}
                      >
                        <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
                          <Typography sx={{ ...monoTextSx, fontWeight: 700, fontSize: "0.8125rem" }}>
                            {booking.booking_id}
                          </Typography>
                          <Chip
                            size="small"
                            data-testid="booking-revision-chip"
                            label={`rev ${booking.revision}`}
                            sx={monoTextSx}
                          />
                          {isCompetitor ? (
                            <Chip
                              size="small"
                              data-testid="competitor-booking-badge"
                              label="Excluded competitor write"
                              sx={semanticChipSx("competitor")}
                            />
                          ) : (
                            <Chip
                              size="small"
                              label="caller booking"
                              sx={semanticChipSx("neutral")}
                            />
                          )}
                        </Box>
                        <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                          {slotLabel(booking.slot_id)}{" "}
                          <Box component="span" sx={{ ...monoTextSx, color: "text.secondary" }}>
                            ({booking.slot_id})
                          </Box>
                        </Typography>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ ...monoTextSx, overflowWrap: "anywhere" }}
                        >
                          {booking.start_utc} → {booking.end_utc}
                        </Typography>
                      </Box>
                    );
                  })
                )}
              </Box>

              <Divider />

              <Box sx={{ display: "grid", gap: 0.75, minWidth: 0 }}>
                <Typography variant="overline" color="text.secondary" sx={{ fontWeight: 600 }}>
                  Mutation history
                </Typography>
                {!ledger || revisions.length === 0 ? (
                  <Box
                    data-testid="ledger-revision-row"
                    sx={{
                      display: "grid",
                      gap: 0.25,
                      py: 1,
                      borderTop: "1px solid var(--cb-palette-divider)",
                      minWidth: 0,
                    }}
                  >
                    <Typography sx={{ ...monoTextSx, fontSize: "0.75rem", fontWeight: 600 }}>
                      rev 1 · B-1 · seed · thursday_10 · fixture
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      No mutations recorded yet. The seeded revision is shown when the session starts.
                    </Typography>
                  </Box>
                ) : (
                  <Box
                    component="ol"
                    data-testid="ledger-revision-list"
                    sx={{
                      display: "grid",
                      gap: 0,
                      m: 0,
                      p: 0,
                      listStyle: "none",
                      minWidth: 0,
                    }}
                  >
                    {revisions.map((revision, revisionIndex) => {
                      const competitor = revision.actor === "competitor";
                      return (
                        <Box
                          component="li"
                          key={`${revision.booking_id}-${revision.revision_no}-${revision.request_key}`}
                          data-testid="ledger-revision-row"
                          sx={{
                            display: "grid",
                            gap: 0.25,
                            py: 1,
                            minWidth: 0,
                            borderTop:
                              revisionIndex === 0
                                ? "none"
                                : "1px solid var(--cb-palette-divider)",
                            ...(competitor
                              ? {
                                  ...semanticSurfaceSx("competitor"),
                                  borderTopColor: "var(--cb-palette-divider)",
                                  borderRadius: "8px",
                                  px: 1,
                                }
                              : {}),
                          }}
                        >
                          <Typography
                            sx={{
                              ...monoTextSx,
                              fontSize: "0.75rem",
                              fontWeight: 600,
                              overflowWrap: "anywhere",
                            }}
                          >
                            rev {revision.revision_no} · {revision.booking_id} · {revision.action} ·{" "}
                            {revision.slot_id}
                            {revision.previous_slot_id ? ` (from ${revision.previous_slot_id})` : ""}{" "}
                            · {revision.actor}
                          </Typography>
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{ ...monoTextSx, overflowWrap: "anywhere" }}
                          >
                            request_key {revision.request_key} · intent {revision.intent_id}
                          </Typography>
                        </Box>
                      );
                    })}
                  </Box>
                )}
              </Box>
            </CardContent>
          </Card>

          <Card data-testid="live-audit-card" sx={{ minWidth: 0 }}>
            <CardContent sx={{ display: "grid", gap: 1.5, minWidth: 0 }}>
              <Box
                sx={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 1,
                }}
              >
                <Typography component="h2" variant="h3" sx={{ fontWeight: 600 }}>
                  Live Audit
                </Typography>
                <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
                  {isDemo ? (
                    <Chip
                      size="small"
                      data-testid="demo-simulation-badge"
                      label="Simulated · Browser Demo Mode"
                      sx={semanticChipSx("review")}
                    />
                  ) : null}
                  {evaluation ? (
                    <Chip
                      size="small"
                      data-testid="live-evaluation-verdict"
                      label={`${evaluation.verdict}${isDemo ? " (simulated)" : ""}`}
                      sx={semanticChipSx(verdictTone(evaluation.verdict))}
                    />
                  ) : sandboxCheck ? (
                    <Chip
                      size="small"
                      data-testid="sandbox-claim-badge"
                      label={`sandbox_claim_check · ${sandboxCheck.verdict}${isDemo ? " (simulated)" : ""}`}
                      sx={semanticChipSx(
                        sandboxCheck.verdict === "Match"
                          ? "pass"
                          : sandboxCheck.verdict === "Contradiction"
                            ? "fail"
                            : sandboxCheck.verdict === "Review"
                              ? "review"
                              : "neutral",
                      )}
                    />
                  ) : (
                    <Chip
                      size="small"
                      label="Awaiting turn"
                      sx={semanticChipSx("neutral")}
                      data-testid="live-evaluation-verdict"
                    />
                  )}
                </Box>
              </Box>

              {isDemo ? (
                <Alert severity="warning" data-testid="demo-simulation-notice" sx={{ py: 0.25 }}>
                  <Typography variant="body2">{BROWSER_DEMO_DISCLAIMER}</Typography>
                </Alert>
              ) : null}

              {evaluation ? (
                <Box
                  component="section"
                  aria-label="Evaluator findings"
                  data-testid="live-evaluator-card"
                  sx={{
                    display: "grid",
                    gap: 1,
                    pt: 1.25,
                    borderTop: "1px solid var(--cb-palette-divider)",
                    minWidth: 0,
                  }}
                >
                  <Typography variant="caption" sx={{ fontWeight: 700 }}>
                    {isDemo ? "Simulated evaluation (not Python evaluator)" : "Authoritative Python evaluator"}{" "}
                    · {evaluation.attempt_id}
                  </Typography>
                  <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
                    {evaluation.findings.map((finding, index) => (
                      <Chip
                        key={`${finding.rule_id}-${index}`}
                        size="small"
                        label={finding.rule_id}
                        sx={{ ...monoTextSx, ...semanticChipSx(verdictTone(finding.verdict)) }}
                      />
                    ))}
                  </Box>
                  {evaluation.findings.map((finding, index) => (
                    <Box
                      key={`${finding.rule_id}-detail-${index}`}
                      sx={{
                        display: "grid",
                        gap: 0.35,
                        py: 0.75,
                        pl: 1,
                        borderLeft: "2px solid var(--cb-palette-divider)",
                        minWidth: 0,
                      }}
                    >
                      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75, alignItems: "center" }}>
                        <Typography sx={{ ...monoTextSx, fontSize: "0.75rem", fontWeight: 700 }}>
                          {finding.rule_id}
                        </Typography>
                        <Chip
                          size="small"
                          label={`${finding.verdict} · ${finding.severity}`}
                          sx={semanticChipSx(verdictTone(finding.verdict))}
                        />
                      </Box>
                      <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                        {finding.reason}
                      </Typography>
                      {finding.quote ? (
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ fontStyle: "italic", overflowWrap: "anywhere" }}
                        >
                          “{finding.quote}”
                        </Typography>
                      ) : null}
                      {finding.citations.length > 0 ? (
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ ...monoTextSx, overflowWrap: "anywhere" }}
                        >
                          Citations: {finding.citations.join(", ")}
                        </Typography>
                      ) : null}
                    </Box>
                  ))}
                </Box>
              ) : null}

              {sandboxCheck ? (
                <Box
                  component="section"
                  aria-label="Sandbox claim check"
                  data-testid="sandbox-claim-card"
                  sx={{
                    display: "grid",
                    gap: 0.75,
                    pt: 1.25,
                    borderTop: "1px solid var(--cb-palette-divider)",
                    minWidth: 0,
                  }}
                >
                  <Typography variant="caption" sx={{ fontWeight: 700 }}>
                    {isDemo ? "Simulated sandbox claim check" : "Python sandbox claim check (not a release verdict)"}
                  </Typography>
                  <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                    {sandboxCheck.reason}
                  </Typography>
                  {sandboxCheck.results.length > 0 ? (
                    <Box sx={{ display: "grid", gap: 0.75 }}>
                      {sandboxCheck.results.map((result, index) => (
                        <Box
                          key={`${result.claim_id ?? "claim"}-${index}`}
                          sx={{
                            display: "grid",
                            gap: 0.25,
                            py: 0.75,
                            pl: 1,
                            borderLeft: "2px solid var(--cb-palette-divider)",
                            minWidth: 0,
                          }}
                        >
                          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5, alignItems: "center" }}>
                            <Chip
                              size="small"
                              label={result.verdict}
                              sx={semanticChipSx(
                                result.verdict === "Match"
                                  ? "pass"
                                  : result.verdict === "Contradiction"
                                    ? "fail"
                                    : "review",
                              )}
                            />
                            <Typography sx={{ ...monoTextSx, fontSize: "0.6875rem" }}>
                              {result.claim_id ?? "claim"} · {result.slot_id ?? "unknown slot"}
                            </Typography>
                          </Box>
                          <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                            {result.reason}
                          </Typography>
                        </Box>
                      ))}
                    </Box>
                  ) : null}
                </Box>
              ) : null}

              {audit ? (
                <Box
                  component="section"
                  aria-label="Claim audit"
                  data-testid="live-claim-audit-card"
                  sx={{
                    display: "grid",
                    gap: 0.75,
                    pt: 1.25,
                    borderTop: "1px solid var(--cb-palette-divider)",
                    minWidth: 0,
                  }}
                >
                  <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
                    <Typography variant="caption" sx={{ fontWeight: 700 }}>
                      {isDemo ? "Simulated claim audit" : "Python claim audit"}
                    </Typography>
                    <Chip
                      size="small"
                      data-testid="live-claim-audit-verdict"
                      label={`${audit.verdict}${isDemo ? " (simulated)" : ""}`}
                      sx={semanticChipSx(claimVerdictTone(audit.verdict))}
                    />
                    <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                      {audit.reason}
                    </Typography>
                  </Box>
                  {audit.results.map((result, index) => (
                    <Box
                      key={`${result.claim_id ?? "audit"}-${index}`}
                      sx={{
                        display: "grid",
                        gap: 0.25,
                        py: 0.75,
                        pl: 1,
                        borderLeft: "2px solid var(--cb-palette-divider)",
                        minWidth: 0,
                      }}
                    >
                      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5, alignItems: "center" }}>
                        <Chip
                          size="small"
                          label={result.verdict}
                          sx={semanticChipSx(claimVerdictTone(result.verdict))}
                        />
                        <Typography sx={{ ...monoTextSx, fontSize: "0.6875rem" }}>
                          {result.claim_id ?? "claim"} · {result.quote ?? result.slot_id ?? ""}
                        </Typography>
                      </Box>
                      <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                        {result.reason}
                      </Typography>
                    </Box>
                  ))}
                </Box>
              ) : null}

              {!lastTurn && !isDemo ? (
                <Typography variant="body2" color="text.secondary">
                  No turn evaluated yet. Send a message to run the Python evaluator or sandbox
                  claim check.
                </Typography>
              ) : null}

              {claims && claims.claims.length > 0 ? (
                <Typography variant="caption" color="text.secondary" sx={{ ...monoTextSx, overflowWrap: "anywhere" }}>
                  Claims extracted: {claims.claims.length} · extractor {claims.extractor_id}
                </Typography>
              ) : null}

              {agentReaction ? (
                <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                  Visi reaction: {agentReaction.feeling} · {agentReaction.activity} —{" "}
                  {agentReaction.reason}
                </Typography>
              ) : null}

              {lastTurn ? (
                <Typography variant="caption" color="text.secondary" sx={{ ...monoTextSx, overflowWrap: "anywhere" }}>
                  Usage: total turns {lastTurn.usage.total_turns ?? turnCount} · tokens{" "}
                  {lastTurn.usage.reported && lastTurn.usage.total_tokens !== null
                    ? lastTurn.usage.total_tokens
                    : "not reported"}
                  {turnToolsForDisplay.length > 0
                    ? ` · tools: ${turnToolsForDisplay.map((tool) => tool.name).join(", ")}`
                    : ""}
                </Typography>
              ) : null}

              <Divider />

              <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1, alignItems: "center" }}>
                <Tooltip
                  title={
                    isDemo
                      ? "Browser Demo Mode results are simulated and never loaded into Release Comparison."
                      : canOpenInComparison
                        ? "Finish the session and open its authoritative artifact bundle in Release Comparison."
                        : "Run a slot-lost or lost-response turn on the Python engine first; only evaluated Python backend sessions can be opened."
                  }
                >
                  <span>
                    <TactileButton
                      type="button"
                      tone="violet"
                      glow
                      size="sm"
                      data-testid="open-session-in-comparison"
                      startIcon={
                        openingComparison ? (
                          <CircularProgress size={14} color="inherit" aria-hidden="true" />
                        ) : (
                          <OpenInNewRoundedIcon aria-hidden="true" sx={{ fontSize: 16 }} />
                        )
                      }
                      disabled={!canOpenInComparison || openingComparison || busy}
                      onClick={() => {
                        void handleOpenInComparison();
                      }}
                    >
                      Open Session in Release Comparison
                    </TactileButton>
                  </span>
                </Tooltip>
                <TactileButton
                  type="button"
                  tone="neutral"
                  size="sm"
                  startIcon={<DownloadRoundedIcon aria-hidden="true" sx={{ fontSize: 16 }} />}
                  data-testid="download-trace-json"
                  onClick={handleDownloadTraceJson}
                >
                  Download Trace JSON
                </TactileButton>
              </Box>
              <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                {isDemo
                  ? "Browser Demo Mode results are client simulations. Open Session in Release Comparison is disabled."
                  : canOpenInComparison
                    ? "Calls POST /api/v1/sessions/{id}/finish and loads the returned artifact bundle into Release Comparison."
                    : config.scenario === "free-sandbox"
                      ? "Free Sandbox turns are checked by sandbox_claim_check only; run slot-lost or lost-response to produce Python evaluator findings for Release Comparison."
                      : "Open Session in Release Comparison becomes available after a successful evaluated Python engine turn."}
              </Typography>
            </CardContent>
          </Card>
        </Box>
      </Box>
    </Box>
  );
}

export default LiveAgentTest;