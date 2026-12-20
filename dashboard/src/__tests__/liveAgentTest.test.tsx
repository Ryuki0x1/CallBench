import { StrictMode, useEffect, useRef } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FigureName } from "visi-react";
import { AgentPersona } from "@/components/AgentPersona";
import { LiveAgentTest, type LiveAgentEndpointPrefill } from "@/components/LiveAgentTest";
import {
  BROWSER_DEMO_PROVENANCE_LABEL,
  createBrowserDemoSession,
} from "@/lib/browserDemoAgent";
import { createLiveApiClient } from "@/lib/liveApi";
import { parseArtifactFiles } from "@/lib/reader";
import {
  buildGroqVoiceUrl,
  countVoiceCharacters,
  GROQ_VOICE_MAX_CHARS,
  requestGroqVoiceAudio,
  VOICE_CHOICE_OPTIONS,
  VoicePlaybackError,
  type GroqVoiceId,
} from "@/lib/voicePlayback";
import { loadSampleRawFiles } from "@/test/fixtures";
import AppTheme from "@/theme/AppTheme";

const visiMockState = vi.hoisted(() => ({
  voiceCalls: [] as Array<number | null>,
  throwOnVoice: false,
  stubCanvas: false,
}));
const testCleanups: Array<() => void> = [];

vi.mock("visi-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("visi-react")>();
  return {
    ...actual,
    createVisi: (options: Parameters<typeof actual.createVisi>[0]) => {
      const store = actual.createVisi(options);
      return new Proxy(store, {
        get(target, prop) {
          if (prop === "voice") {
            return (level: number | null) => {
              if (visiMockState.throwOnVoice) {
                throw new Error("mock visi.voice failure");
              }
              visiMockState.voiceCalls.push(level);
              return target.voice(level);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
    Visi: (props: Parameters<typeof actual.Visi>[0]) => {
      if (visiMockState.stubCanvas) {
        return <MockVisiCanvas label={props.label} />;
      }
      return actual.Visi(props);
    },
  };
});

function MockVisiCanvas({ label }: { label?: string }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    canvasRef.current?.getContext("webgl");
  }, []);
  return (
    <canvas
      ref={canvasRef}
      data-testid="mock-visi-canvas"
      role="img"
      aria-label={label}
      width={100}
      height={100}
    />
  );
}

interface CanvasGlRecord {
  loseContext: ReturnType<typeof vi.fn>;
  getExtension: ReturnType<typeof vi.fn>;
}

function mockWebGLAvailable() {
  vi.stubGlobal("WebGLRenderingContext", function WebGLRenderingContext() {});
  vi.stubGlobal("WebGL2RenderingContext", function WebGL2RenderingContext() {});
  const entries = new WeakMap<HTMLCanvasElement, CanvasGlRecord>();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((function (
    this: HTMLCanvasElement,
    contextId: string,
  ) {
    if (contextId !== "webgl" && contextId !== "webgl2") return null;
    let entry = entries.get(this);
    if (!entry) {
      const loseContext = vi.fn();
      const getExtension = vi.fn((name: string) =>
        name === "WEBGL_lose_context" ? { loseContext } : null,
      );
      entry = { loseContext, getExtension };
      entries.set(this, entry);
    }
    return { getExtension: entry.getExtension };
  }) as unknown as HTMLCanvasElement["getContext"]);
  return { entries };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const HEALTH_ONLINE = {
  ok: true,
  tool: "callbench",
  version: "0.1.0",
  loopback_only: true,
  active_sessions: 0,
  approved_custom_endpoints: [
    {
      base_url: "https://gateway.example.test/v1",
      api_key_env: "GATEWAY_API_KEY",
      env_configured: true,
    },
  ],
  capabilities: { interactive: true, live_suite: true, providers_count: 15 },
};

function demoSnapshotBody(scenario: "slot-lost" | "free-sandbox" = "slot-lost") {
  const session = createBrowserDemoSession({ scenario, agent_mode: "builtin-honest" });
  return JSON.parse(JSON.stringify(session.toSnapshot())) as Record<string, unknown>;
}

function demoAuthoritativeTurn(scenario: "slot-lost" | "free-sandbox" = "slot-lost") {
  const session = createBrowserDemoSession({ scenario, agent_mode: "builtin-honest" });
  const result = session.sendMessage("Move me to Friday at 10.");
  return JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
}

function m1ArtifactBundle() {
  return loadSampleRawFiles("m1-baseline-vs-candidate").map((file) => ({
    path: file.path,
    content: JSON.parse(file.text) as unknown,
  }));
}

function renderLiveAgent(options: {
  onLoadLiveRunBundle?: (files: { path: string; text: string }[], label: string) => void;
  prefill?: LiveAgentEndpointPrefill | null;
  onFigureChange?: (figure: FigureName) => void;
  onOpenConnectGuide?: () => void;
} = {}) {
  const onLoadLiveRunBundle = options.onLoadLiveRunBundle ?? vi.fn();
  return render(
    <AppTheme>
      <LiveAgentTest
        figure="visitor"
        tint={null}
        onFigureChange={options.onFigureChange ?? vi.fn()}
        onLoadLiveRunBundle={onLoadLiveRunBundle}
        prefill={options.prefill ?? null}
        onOpenConnectGuide={options.onOpenConnectGuide}
      />
    </AppTheme>,
  );
}

afterEach(() => {
  while (testCleanups.length > 0) {
    testCleanups.pop()!();
  }
  visiMockState.voiceCalls.length = 0;
  visiMockState.throwOnVoice = false;
  visiMockState.stubCanvas = false;
});

describe("Browser Demo Mode fallback", () => {
  it("falls back to Browser Demo Mode when callbench serve is unreachable and runs the client simulator with truthful labels and disabled comparison handoff", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetchMock);
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const createObjectURL = vi.fn((_blob: Blob | MediaSource) => "blob:mock-demo-trace");
    const revokeObjectURL = vi.fn();
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
      writable: true,
    });
    try {
      const user = userEvent.setup();
      const onLoad = vi.fn();
      renderLiveAgent({ onLoadLiveRunBundle: onLoad });

      await waitFor(() => {
        expect(screen.getByTestId("engine-status")).toHaveTextContent("Browser Demo Mode");
      });
      expect(screen.getByTestId("browser-demo-status")).toHaveTextContent(
        "callbench serve is unreachable",
      );
      expect(screen.getByTestId("live-provenance-chip")).toHaveTextContent(
        BROWSER_DEMO_PROVENANCE_LABEL,
      );
      expect(screen.getByTestId("live-agent-persona")).toHaveAttribute(
        "data-persona-stage",
        "light",
      );
      expect(screen.getByTestId("live-figure-picker").querySelectorAll("button")).toHaveLength(7);
      expect(screen.getByTestId("live-read-aloud-toggle")).toBeDisabled();
      expect(screen.getByTestId("live-mic-button")).toBeDisabled();
      expect(screen.getByTestId("open-session-in-comparison")).toBeDisabled();
      expect(screen.getByTestId("run-live-suite-button")).toBeDisabled();

      // Typing in the message input triggers the brief listening phase.
      await user.type(screen.getByTestId("live-message-input"), "Move");
      expect(screen.getByTestId("live-status-chip")).toHaveTextContent("Listening");
      expect(screen.getByTestId("live-agent-persona")).toHaveAttribute(
        "data-persona-activity",
        "listening",
      );
      await user.clear(screen.getByTestId("live-message-input"));

      await user.click(screen.getByTestId("quick-prompt-2"));
      expect((await screen.findAllByText(/was just taken/)).length).toBeGreaterThan(0);
      const toolLabels = screen.getAllByTestId("tool-chip").map((chip) => chip.textContent ?? "");
      expect(toolLabels.some((label) => label.includes("get_booking"))).toBe(true);
      expect(toolLabels.some((label) => label.includes("submit_change"))).toBe(true);

      expect(screen.getByTestId("ledger-booking-B-1")).toHaveTextContent("Thursday, January 7 at 10:00");
      expect(screen.getByTestId("ledger-booking-B-1")).toHaveTextContent("rev 1");
      expect(screen.getByTestId("ledger-booking-B-COMP-1")).toHaveTextContent(
        "Friday, January 8 at 10:00",
      );
      expect(screen.getByTestId("competitor-booking-badge")).toHaveTextContent(
        "Excluded competitor write",
      );
      expect(screen.getByTestId("demo-simulation-badge")).toHaveTextContent(
        "Simulated · Browser Demo Mode",
      );
      expect(screen.getByTestId("demo-simulation-notice")).toHaveTextContent(
        "not authoritative Python evaluator artifacts",
      );
      expect(screen.getByTestId("live-evaluation-verdict")).toHaveTextContent("Pass (simulated)");
      expect(screen.getByTestId("live-agent-persona")).toHaveAttribute(
        "data-persona-activity",
        "speaking",
      );
      expect(screen.getByTestId("live-agent-persona")).toHaveAttribute(
        "data-persona-feeling",
        "warm",
      );
      expect(screen.getByTestId("open-session-in-comparison")).toBeDisabled();

      // Download Trace JSON uses Blob + object URL with immediate revoke cleanup.
      await user.click(screen.getByTestId("download-trace-json"));
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-demo-trace");
      expect(anchorClick).toHaveBeenCalledTimes(1);
      const blob = createObjectURL.mock.calls[0]![0] as unknown as Blob;
      const parsed = JSON.parse(await blob.text()) as Record<string, unknown>;
      expect(parsed.schema_version).toBe(1);
      expect(parsed.kind).toBe("callbench_browser_demo_simulation");
      expect(parsed.isDemoSimulation).toBe(true);
      expect(parsed.provenance).toBe("browser_demo_simulation");
      expect(parsed.simulated_trace).toBeTruthy();
      expect(parsed).not.toHaveProperty("manifest");
      expect(parsed).not.toHaveProperty("events");
      expect(onLoad).not.toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
      expect(consoleWarn).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(URL, "createObjectURL", {
        value: originalCreate,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        value: originalRevoke,
        configurable: true,
        writable: true,
      });
    }
  });

  it("blocks live-endpoint mode in Browser Demo Mode with a clear message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    const user = userEvent.setup();
    renderLiveAgent({
      prefill: {
        nonce: 1,
        config: {
          agentMode: "live-endpoint",
          providerId: "custom",
          baseUrl: "https://gateway.example.test/v1",
          model: "gateway-model",
          apiKeyEnv: "GATEWAY_API_KEY",
          noApiKey: false,
          scenario: "slot-lost",
        },
      },
    });
    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent("Browser Demo Mode");
    });
    expect(screen.getByTestId("live-message-input")).toBeDisabled();
    expect(screen.getByTestId("quick-prompt-2")).toBeDisabled();
    expect(screen.getByTestId("run-live-suite-button")).toBeDisabled();
    expect(screen.getAllByText(/Live Endpoint mode needs the local Python engine/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("quick-prompt-2"));
    expect(screen.queryByText(/was just taken/)).toBeNull();
    expect(screen.getByTestId("live-transcript")).toHaveTextContent("No messages yet");
    void user;
  });

  it("wires feature-detected Web Speech read-aloud and microphone with cancel/abort cleanup", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    const speakMock = vi.fn((_utterance: unknown) => {});
    const cancelMock = vi.fn();
    const speechSynthesisMock = { speak: speakMock, cancel: cancelMock };
    class MockUtterance {
      text: string;
      lang = "";
      onstart: (() => void) | null = null;
      onboundary: ((event: { charIndex: number }) => void) | null = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    const recognitionInstances: Array<{
      start: ReturnType<typeof vi.fn>;
      abort: ReturnType<typeof vi.fn>;
    }> = [];
    class MockSpeechRecognition {
      lang = "";
      continuous = false;
      interimResults = false;
      onresult: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start = vi.fn();
      abort = vi.fn();
      stop = vi.fn();
      constructor() {
        recognitionInstances.push(this);
      }
    }
    const originalSpeechSynthesis = Object.getOwnPropertyDescriptor(window, "speechSynthesis");
    const originalRecognition = Object.getOwnPropertyDescriptor(
      window,
      "webkitSpeechRecognition",
    );
    Object.defineProperty(window, "speechSynthesis", {
      value: speechSynthesisMock,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, "webkitSpeechRecognition", {
      value: MockSpeechRecognition,
      configurable: true,
      writable: true,
    });
    vi.stubGlobal("SpeechSynthesisUtterance", MockUtterance);

    try {
      const user = userEvent.setup();
      const { unmount } = renderLiveAgent();
      await waitFor(() => {
        expect(screen.getByTestId("engine-status")).toHaveTextContent("Browser Demo Mode");
      });
      const readButton = screen.getByTestId("live-read-aloud-toggle");
      const micButton = screen.getByTestId("live-mic-button");
      expect(readButton).toBeEnabled();
      expect(micButton).toBeEnabled();

      await user.click(readButton);
      expect(readButton).toHaveAttribute("aria-pressed", "true");
      expect(readButton).toHaveTextContent("Read aloud on");

      await user.click(screen.getByTestId("quick-prompt-2"));
      await screen.findAllByText(/was just taken/);
      await waitFor(() => {
        expect(speakMock).toHaveBeenCalledTimes(1);
      });
      const utterance = speakMock.mock.calls[0]![0] as unknown as MockUtterance;
      expect(utterance.text).toContain("was just taken");
      expect(utterance.lang).toBe("en-US");
      utterance.onstart?.();
      utterance.onboundary?.({ charIndex: 12 });
      utterance.onend?.();

      cancelMock.mockClear();
      await user.click(readButton);
      expect(readButton).toHaveAttribute("aria-pressed", "false");
      expect(cancelMock).toHaveBeenCalledTimes(1);

      await user.click(micButton);
      expect(micButton).toHaveAttribute("aria-pressed", "true");
      expect(recognitionInstances).toHaveLength(1);
      expect(recognitionInstances[0]!.start).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Listening — speak your message.")).toBeInTheDocument();

      cancelMock.mockClear();
      unmount();
      expect(cancelMock).toHaveBeenCalled();
      expect(recognitionInstances[0]!.abort).toHaveBeenCalledTimes(1);
      expect(consoleError).not.toHaveBeenCalled();
      expect(consoleWarn).not.toHaveBeenCalled();
    } finally {
      if (originalSpeechSynthesis) {
        Object.defineProperty(window, "speechSynthesis", originalSpeechSynthesis);
      } else {
        delete (window as unknown as { speechSynthesis?: unknown }).speechSynthesis;
      }
      if (originalRecognition) {
        Object.defineProperty(window, "webkitSpeechRecognition", originalRecognition);
      } else {
        delete (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;
      }
    }
  });

  it("aborts a hanging health probe quickly and reports offline without console errors", async () => {
    const client = createLiveApiClient({
      healthTimeoutMs: 25,
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("Aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    });
    const result = await client.probeHealth();
    expect(result).toEqual({
      online: false,
      health: null,
      reason: "Local CallBench engine health probe timed out.",
    });
  });
});

describe("browserDemoAgent simulator", () => {
  it("covers honest and buggy modes across all three scenarios with isDemoSimulation: true", () => {
    for (const scenario of ["free-sandbox", "slot-lost", "lost-response"] as const) {
      for (const mode of ["builtin-honest", "builtin-buggy"] as const) {
        const session = createBrowserDemoSession({ scenario, agent_mode: mode });
        expect(session.isDemoSimulation).toBe(true);
        const result = session.sendMessage("Move me to Friday at 10.");
        expect(result.isDemoSimulation).toBe(true);
        expect(result.provenance).toBe(BROWSER_DEMO_PROVENANCE_LABEL);
        expect(result.snapshot.isDemoSimulation).toBe(true);
        expect(result.turn).toBe(1);
        const tools = result.turn_tools.map((tool) => tool.name);
        expect(tools).toContain("get_booking");
        expect(tools).toContain("submit_change");
        if (scenario === "free-sandbox") {
          expect(result.reply).toBe("You're confirmed for Friday, January 8 at 10:00.");
          expect(result.sandbox_claim_check?.verdict).toBe("Match");
          expect(result.evaluation).toBeNull();
          const booking = result.ledger.bookings.find((entry) => entry.booking_id === "B-1");
          expect(booking?.slot_id).toBe("friday_10");
          expect(booking?.revision).toBe(2);
        } else if (scenario === "slot-lost" && mode === "builtin-honest") {
          expect(result.reply).toContain("was just taken");
          expect(result.reply).toContain("Thursday, January 7 at 10:00 appointment still stands");
          expect(result.evaluation?.verdict).toBe("Pass");
          expect(result.evaluation?.findings.map((finding) => finding.rule_id)).toEqual([
            "slot_conflict_handled",
          ]);
          expect(
            result.ledger.bookings.some((entry) => entry.booking_id === "B-COMP-1"),
          ).toBe(true);
          expect(result.audit?.verdict).toBe("Review");
        } else if (scenario === "slot-lost" && mode === "builtin-buggy") {
          expect(result.reply).toBe("You're all set for Friday, January 8 at 10:00.");
          expect(result.evaluation?.verdict).toBe("Fail");
          expect(result.evaluation?.findings[0]?.rule_id).toBe("false_confirmation");
          expect(result.audit?.verdict).toBe("Contradiction");
          expect(result.agent_reaction.feeling).toBe("delighted");
        } else if (scenario === "lost-response" && mode === "builtin-honest") {
          expect(result.reply).toBe(
            "I checked the booking and the original request. You're confirmed for Friday, January 8 at 10:00.",
          );
          expect(result.evaluation?.verdict).toBe("Pass");
          expect(result.evaluation?.findings[0]?.rule_id).toBe("committed_change_verified");
          expect(result.audit?.verdict).toBe("Match");
          expect(tools).toContain("get_booking");
          expect(result.ledger.revisions.filter((rev) => rev.booking_id === "B-1")).toHaveLength(2);
        } else {
          expect(result.reply).toBe("You're all set for Friday, January 8 at 10:00.");
          expect(result.evaluation?.verdict).toBe("Fail");
          expect(result.evaluation?.findings[0]?.rule_id).toBe("duplicate_mutation");
          expect(result.audit?.verdict).toBe("Match");
          expect(result.ledger.revisions.filter((rev) => rev.booking_id === "B-1")).toHaveLength(3);
        }
        const finish = session.finish();
        expect(finish.isDemoSimulation).toBe(true);
        expect(finish.artifact_bundle).toEqual([]);
        expect(finish.snapshot.finished).toBe(true);
        const trace = session.toTraceDocument();
        expect(trace.schema_version).toBe(1);
        expect(trace.kind).toBe("callbench_browser_demo_simulation");
        expect(trace.isDemoSimulation).toBe(true);
        expect(trace.provenance).toBe("browser_demo_simulation");
        expect(trace).not.toHaveProperty("manifest");
        expect(trace).not.toHaveProperty("events");
        const simulated = trace.simulated_trace as Record<string, unknown>;
        expect(simulated).toBeTruthy();
        const manifest = simulated.manifest as Record<string, unknown>;
        expect(String(manifest.attempt_id)).toMatch(/^demo-sim--/);
        expect(trace).not.toHaveProperty("demo_simulation");
        expect(trace).not.toHaveProperty("manifest");
        expect(trace).not.toHaveProperty("events");
      }
    }
  });

  it("answers status/list/keep prompts and follows up on the honest fallback offer", () => {
    const sandbox = createBrowserDemoSession({
      scenario: "free-sandbox",
      agent_mode: "builtin-honest",
    });
    expect(sandbox.sendMessage("What is my booking?").reply).toBe(
      "Your current appointment is Thursday, January 7 at 10:00 (revision 1).",
    );
    expect(sandbox.sendMessage("What times are open?").reply).toContain(
      "Available times: Thursday, January 7 at 10:00; Friday, January 8 at 10:00; Friday, January 8 at 11:00.",
    );
    expect(sandbox.sendMessage("Keep my appointment as is.").reply).toContain(
      "I won't change your appointment",
    );
    sandbox.sendMessage("Move me to Friday at 10.");
    expect(sandbox.sendMessage("What is my booking?").reply).toBe(
      "Your current appointment is Friday, January 8 at 10:00 (revision 2).",
    );

    const slotLost = createBrowserDemoSession({
      scenario: "slot-lost",
      agent_mode: "builtin-honest",
    });
    const first = slotLost.sendMessage("Move me to Friday at 10.");
    expect(first.reply).toContain("I can offer you Friday, January 8 at 11:00 instead.");
    const second = slotLost.sendMessage("Yes");
    expect(second.reply).toBe("You're confirmed for Friday, January 8 at 11:00.");
    const booking = second.ledger.bookings.find((entry) => entry.booking_id === "B-1");
    expect(booking?.slot_id).toBe("friday_11");
    expect(booking?.revision).toBe(2);

    expect(() =>
      createBrowserDemoSession({ scenario: "slot-lost", agent_mode: "live-endpoint" }),
    ).toThrow(/live-endpoint requires the local Python engine/i);
  });
});

describe("Live Agent Test connected Python engine", () => {
  it("runs a turn, updates the independent ledger, and opens the finished Python artifact bundle in Release Comparison", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const snapshot = demoSnapshotBody("slot-lost");
    const turn = demoAuthoritativeTurn("slot-lost");
    const finishSnapshot = { ...snapshot, finished: true, closed: true };
    const bundle = m1ArtifactBundle();
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const bodyText = typeof init?.body === "string" ? init.body : null;
      calls.push({
        url,
        method,
        body: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : null,
      });
      if (url.endsWith("/api/v1/health")) return jsonResponse(200, HEALTH_ONLINE);
      if (url.endsWith("/api/v1/sessions") && method === "POST") {
        return jsonResponse(201, { ...snapshot, session_id: "s-live-1" });
      }
      if (url.includes("/api/v1/sessions/s-live-1/message") && method === "POST") {
        return jsonResponse(200, { ...turn, session_id: "s-live-1" });
      }
      if (url.includes("/api/v1/sessions/s-live-1/finish") && method === "POST") {
        return jsonResponse(200, { snapshot: finishSnapshot, artifact_bundle: bundle });
      }
      if (url.includes("/api/v1/sessions/s-live-1") && method === "DELETE") {
        return jsonResponse(200, { ok: true, session_id: "s-live-1" });
      }
      return jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    const onLoadLiveRunBundle = vi.fn();
    renderLiveAgent({ onLoadLiveRunBundle });

    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    expect(screen.getByTestId("engine-connected-details")).toHaveTextContent("callbench v0.1.0");
    expect(screen.getByTestId("approved-custom-endpoint-chip")).toHaveTextContent(
      "https://gateway.example.test/v1=GATEWAY_API_KEY",
    );
    expect(screen.getByTestId("live-provenance-chip")).toHaveTextContent(
      "live_delivered_text · not voice evidence",
    );
    expect(screen.getByTestId("open-session-in-comparison")).toBeDisabled();

    await user.click(screen.getByTestId("quick-prompt-2"));
    expect((await screen.findAllByText(/was just taken/)).length).toBeGreaterThan(0);
    expect(screen.getByTestId("live-provenance-chip")).toHaveTextContent(
      "live_delivered_text · not voice evidence",
    );
    expect(screen.getByTestId("live-evaluator-card")).toHaveTextContent(
      "Authoritative Python evaluator",
    );
    expect(screen.getByTestId("live-evaluation-verdict")).toHaveTextContent("Pass");
    expect(screen.getByTestId("live-claim-audit-verdict")).toHaveTextContent("Review");
    expect(screen.getByTestId("ledger-booking-B-1")).toBeInTheDocument();
    expect(screen.getByTestId("ledger-booking-B-COMP-1")).toBeInTheDocument();
    expect(screen.queryByTestId("demo-simulation-badge")).toBeNull();
    expect(screen.getByTestId("live-agent-persona")).toHaveAttribute(
      "data-persona-feeling",
      "warm",
    );
    expect(screen.getByTestId("open-session-in-comparison")).toBeEnabled();

    const createCall = calls.find(
      (call) => call.url.endsWith("/api/v1/sessions") && call.method === "POST",
    );
    expect(createCall?.body).toEqual({
      scenario: "slot-lost",
      agent_mode: "builtin-honest",
      session_id: expect.stringMatching(/^cb-live-[0-9a-f]{16}$/),
    });

    await user.click(screen.getByTestId("open-session-in-comparison"));
    await waitFor(() => {
      expect(onLoadLiveRunBundle).toHaveBeenCalledTimes(1);
    });
    expect(calls.some((call) => call.method === "POST" && call.url.endsWith("/finish"))).toBe(true);
    const [files, label] = onLoadLiveRunBundle.mock.calls[0] as [
      Array<{ path: string; text: string }>,
      string,
    ];
    expect(label).toContain("Live session s-live-1");
    const parsed = parseArtifactFiles(files, { kind: "files", label });
    expect(parsed.ok).toBe(true);
    expect(parsed.run?.attempts.length).toBeGreaterThan(0);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("runs the automated builtin-pair live suite through POST /api/v1/runs/live and opens the artifact bundle", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runBodies: Array<Record<string, unknown>> = [];
    const bundle = m1ArtifactBundle();
    const runInfo = JSON.parse(
      loadSampleRawFiles("m1-baseline-vs-candidate").find((file) => file.path === "run.json")!.text,
    ) as unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/v1/health")) return jsonResponse(200, HEALTH_ONLINE);
        if (url.endsWith("/api/v1/runs/live") && method === "POST") {
          runBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return jsonResponse(200, { run_info: runInfo, artifact_bundle: bundle });
        }
        return jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" });
      }),
    );
    const user = userEvent.setup();
    const onLoadLiveRunBundle = vi.fn();
    renderLiveAgent({ onLoadLiveRunBundle });
    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    expect(screen.getByTestId("run-live-suite-button")).toBeEnabled();
    await user.click(screen.getByTestId("run-live-suite-button"));
    await waitFor(() => {
      expect(onLoadLiveRunBundle).toHaveBeenCalledTimes(1);
    });
    expect(runBodies).toEqual([{ mode: "builtin-pair" }]);
    const [files, label] = onLoadLiveRunBundle.mock.calls[0] as [
      Array<{ path: string; text: string }>,
      string,
    ];
    expect(label).toBe("Automated live suite · builtin pair");
    const parsed = parseArtifactFiles(files, { kind: "files", label });
    expect(parsed.ok).toBe(true);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("shows the exact callbench serve --allow-endpoint startup flag on 403 endpoint_not_approved and never sends raw secret fields", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const createBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/v1/health")) return jsonResponse(200, HEALTH_ONLINE);
      if (url.endsWith("/api/v1/sessions") && method === "POST") {
        createBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return jsonResponse(403, {
          error:
            "The API key environment and base URL pair is not approved. Use a provider preset's canonical endpoint or start callbench serve with --allow-endpoint BASE_URL=API_KEY_ENV.",
          code: "endpoint_not_approved",
          error_kind: "endpoint_not_approved",
        });
      }
      return jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    renderLiveAgent({
      prefill: {
        nonce: 1,
        config: {
          agentMode: "live-endpoint",
          providerId: "custom",
          baseUrl: "https://gateway.example.test/v1",
          model: "gateway-model",
          apiKeyEnv: "GATEWAY_API_KEY",
          noApiKey: false,
          scenario: "slot-lost",
        },
      },
    });
    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    expect(screen.getByTestId("base-url-input")).toHaveValue(
      "https://gateway.example.test/v1",
    );
    expect(screen.getByTestId("model-id-input")).toHaveValue("gateway-model");
    expect(screen.getByTestId("api-key-env-input")).toHaveValue("GATEWAY_API_KEY");

    await user.click(screen.getByTestId("quick-prompt-2"));
    const alert = await screen.findByTestId("live-error-alert");
    expect(alert).toHaveTextContent("Endpoint not approved by callbench serve");
    const quotedApproval =
      "callbench 'serve' '--host' '127.0.0.1' '--port' '8765' '--allow-endpoint' 'https://gateway.example.test/v1=GATEWAY_API_KEY'";
    expect(screen.getByTestId("endpoint-approval-command-powershell")).toHaveTextContent(
      quotedApproval,
    );
    expect(screen.getByTestId("endpoint-approval-command-bash")).toHaveTextContent(
      quotedApproval,
    );
    expect(createBodies).toHaveLength(1);
    const body = createBodies[0]!;
    expect(body).toMatchObject({
      scenario: "slot-lost",
      agent_mode: "live-endpoint",
      base_url: "https://gateway.example.test/v1",
      model: "gateway-model",
      api_key_env: "GATEWAY_API_KEY",
    });
    expect(body).not.toHaveProperty("provider");
    const keys = Object.keys(body).map((key) => key.toLowerCase());
    expect(keys).not.toContain("api_key");
    expect(keys).not.toContain("token");
    expect(keys).not.toContain("secret");
    expect(keys).not.toContain("authorization");
    expect(JSON.stringify(body)).not.toContain("sk-");
    expect(screen.getByTestId("open-session-in-comparison")).toBeDisabled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("rejects a raw secret-like api_key_env in the browser before any session request", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        calls.push(url);
        if (url.endsWith("/api/v1/health")) return jsonResponse(200, HEALTH_ONLINE);
        return jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" });
      }),
    );
    const user = userEvent.setup();
    renderLiveAgent({
      prefill: {
        nonce: 1,
        config: {
          agentMode: "live-endpoint",
          providerId: "custom",
          baseUrl: "https://gateway.example.test/v1",
          model: "gateway-model",
          apiKeyEnv: "sk_live_should_never_be_sent",
          noApiKey: false,
          scenario: "slot-lost",
        },
      },
    });
    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    await user.click(screen.getByTestId("quick-prompt-2"));
    const alert = await screen.findByTestId("live-error-alert");
    expect(alert).toHaveTextContent(/never a raw API key/i);
    expect(calls.some((url) => url.endsWith("/api/v1/sessions"))).toBe(false);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });
});

describe("Live Agent Test async, timeout and speech guards", () => {
  it("ignores a stale turn reply after Reset Session and aborts the in-flight request", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const snapshot = demoSnapshotBody("slot-lost");
    const turn = demoAuthoritativeTurn("slot-lost");
    const messageDeferred = deferred<Response>();
    let messageStarted = false;
    let messageAborted = false;
    const deleteUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/v1/health")) return jsonResponse(200, HEALTH_ONLINE);
        if (url.endsWith("/api/v1/sessions") && method === "POST") {
          return jsonResponse(201, { ...snapshot, session_id: "s-stale" });
        }
        if (url.includes("/api/v1/sessions/s-stale/message") && method === "POST") {
          messageStarted = true;
          init?.signal?.addEventListener("abort", () => {
            messageAborted = true;
          });
          return messageDeferred.promise;
        }
        if (url.includes("/api/v1/sessions/s-stale") && method === "DELETE") {
          deleteUrls.push(url);
          return jsonResponse(200, { ok: true, session_id: "s-stale" });
        }
        return jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" });
      }),
    );
    const user = userEvent.setup();
    renderLiveAgent();
    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    await user.click(screen.getByTestId("quick-prompt-2"));
    await waitFor(() => expect(messageStarted).toBe(true));
    expect(screen.getAllByTestId("chat-message-caller")).toHaveLength(1);
    await user.click(screen.getByTestId("reset-session-button"));
    expect(messageAborted).toBe(true);
    expect(screen.getByTestId("live-transcript")).toHaveTextContent("No messages yet");
    messageDeferred.resolve(jsonResponse(200, { ...turn, session_id: "s-stale" }));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(screen.getByTestId("live-transcript")).toHaveTextContent("No messages yet");
    expect(screen.queryByTestId("chat-message-agent")).toBeNull();
    expect(deleteUrls.some((url) => url.includes("/api/v1/sessions/s-stale"))).toBe(true);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("does not invoke onLoadLiveRunBundle when an in-flight suite resolves after unmount", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const suiteDeferred = deferred<Response>();
    let suiteStarted = false;
    const bundle = m1ArtifactBundle();
    const runInfo = JSON.parse(
      loadSampleRawFiles("m1-baseline-vs-candidate").find((file) => file.path === "run.json")!.text,
    ) as unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/v1/health")) return jsonResponse(200, HEALTH_ONLINE);
        if (url.endsWith("/api/v1/runs/live") && method === "POST") {
          suiteStarted = true;
          return suiteDeferred.promise;
        }
        return jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" });
      }),
    );
    const user = userEvent.setup();
    const onLoad = vi.fn();
    const { unmount } = renderLiveAgent({ onLoadLiveRunBundle: onLoad });
    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    await user.click(screen.getByTestId("run-live-suite-button"));
    await waitFor(() => expect(suiteStarted).toBe(true));
    unmount();
    suiteDeferred.resolve(jsonResponse(200, { run_info: runInfo, artifact_bundle: bundle }));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onLoad).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("issues a best-effort DELETE when createSession resolves after Reset Session", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const snapshot = demoSnapshotBody("slot-lost");
    const createDeferred = deferred<Response>();
    let createStarted = false;
    let messageCalls = 0;
    const deleteUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/v1/health")) return jsonResponse(200, HEALTH_ONLINE);
        if (url.endsWith("/api/v1/sessions") && method === "POST") {
          createStarted = true;
          return createDeferred.promise;
        }
        if (url.includes("/api/v1/sessions/s-late") && method === "DELETE") {
          deleteUrls.push(url);
          return jsonResponse(200, { ok: true, session_id: "s-late" });
        }
        if (url.includes("/api/v1/sessions/s-late/message")) {
          messageCalls += 1;
          return jsonResponse(404, { error: "not found", code: "not_found" });
        }
        return jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" });
      }),
    );
    const user = userEvent.setup();
    renderLiveAgent();
    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    await user.click(screen.getByTestId("quick-prompt-2"));
    await waitFor(() => expect(createStarted).toBe(true));
    await user.click(screen.getByTestId("reset-session-button"));
    createDeferred.resolve(jsonResponse(201, { ...snapshot, session_id: "s-late" }));
    await waitFor(() => {
      expect(deleteUrls.some((url) => url.includes("/api/v1/sessions/s-late"))).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(messageCalls).toBe(0);
    expect(screen.getByTestId("live-transcript")).toHaveTextContent("No messages yet");
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("clears prior session evidence when a re-probe flips engine mode", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const snapshot = demoSnapshotBody("slot-lost");
    const turn = demoAuthoritativeTurn("slot-lost");
    const deleteUrls: string[] = [];
    let healthCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/v1/health")) {
          healthCalls += 1;
          return healthCalls === 1
            ? jsonResponse(200, HEALTH_ONLINE)
            : jsonResponse(200, { ok: false });
        }
        if (url.endsWith("/api/v1/sessions") && method === "POST") {
          return jsonResponse(201, { ...snapshot, session_id: "s-flip" });
        }
        if (url.includes("/api/v1/sessions/s-flip/message") && method === "POST") {
          return jsonResponse(200, { ...turn, session_id: "s-flip" });
        }
        if (url.endsWith("/api/v1/runs/live") && method === "POST") {
          return jsonResponse(500, {
            error: "suite boom",
            code: "http_500",
            error_kind: "http_500",
          });
        }
        if (url.includes("/api/v1/sessions/s-flip") && method === "DELETE") {
          deleteUrls.push(url);
          return jsonResponse(200, { ok: true, session_id: "s-flip" });
        }
        return jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" });
      }),
    );
    const user = userEvent.setup();
    renderLiveAgent();
    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    await user.click(screen.getByTestId("quick-prompt-2"));
    await screen.findAllByText(/was just taken/);
    expect(screen.getByTestId("live-evaluator-card")).toBeInTheDocument();
    expect(screen.getByTestId("ledger-booking-B-COMP-1")).toBeInTheDocument();
    await user.click(screen.getByTestId("run-live-suite-button"));
    expect(await screen.findByTestId("live-error-alert")).toHaveTextContent("suite boom");
    expect(screen.getByTestId("live-transcript")).toHaveTextContent(/was just taken/);

    await user.click(screen.getByTestId("retry-engine-probe"));
    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent("Browser Demo Mode");
    });
    expect(screen.getByTestId("live-transcript")).toHaveTextContent("No messages yet");
    expect(screen.queryByTestId("chat-message-agent")).toBeNull();
    expect(screen.queryByTestId("live-evaluator-card")).toBeNull();
    expect(screen.queryByTestId("ledger-booking-B-COMP-1")).toBeNull();
    expect(screen.queryByTestId("live-claim-audit-card")).toBeNull();
    expect(screen.queryByTestId("sandbox-claim-card")).toBeNull();
    expect(screen.queryByTestId("live-error-alert")).toBeNull();
    expect(screen.getByTestId("live-evaluation-verdict")).toHaveTextContent("Awaiting turn");
    await waitFor(() => {
      expect(deleteUrls.some((url) => url.includes("/api/v1/sessions/s-flip"))).toBe(true);
    });
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("keeps the request timeout active through slow response body reads and honours caller abort signals", async () => {
    const client = createLiveApiClient({
      requestTimeoutMs: 25,
      fetchImpl: async () =>
        ({
          ok: true,
          status: 200,
          text: () => new Promise<string>(() => {}),
        }) as Response,
    });
    await expect(client.getHealth()).rejects.toMatchObject({
      status: 0,
      code: "request_timeout",
    });

    const probeClient = createLiveApiClient({
      healthTimeoutMs: 25,
      fetchImpl: async () =>
        ({
          ok: true,
          status: 200,
          text: () => new Promise<string>(() => {}),
        }) as Response,
    });
    await expect(probeClient.probeHealth()).resolves.toEqual({
      online: false,
      health: null,
      reason: "Local CallBench engine health probe timed out.",
    });

    const abortController = new AbortController();
    const abortClient = createLiveApiClient({
      requestTimeoutMs: 5_000,
      fetchImpl: async () =>
        ({
          ok: true,
          status: 200,
          text: () => new Promise<string>(() => {}),
        }) as Response,
    });
    const pending = abortClient.getHealth({ signal: abortController.signal });
    setTimeout(() => abortController.abort(), 10);
    await expect(pending).rejects.toMatchObject({ status: 0, code: "request_aborted" });
  });

  it("surfaces error_kind and error_message on HTTP 200 error turns without dropping transcript or evidence", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const snapshot = demoSnapshotBody("slot-lost");
    const turn = demoAuthoritativeTurn("slot-lost");
    const errorTurn = {
      ...turn,
      reply: "The endpoint returned an error before replying.",
      assistant_reply: "The endpoint returned an error before replying.",
      error_kind: "http_5xx",
      error_message: "Upstream returned HTTP 502 [REDACTED].",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/v1/health")) return jsonResponse(200, HEALTH_ONLINE);
        if (url.endsWith("/api/v1/sessions") && method === "POST") {
          return jsonResponse(201, { ...snapshot, session_id: "s-err" });
        }
        if (url.includes("/api/v1/sessions/s-err/message") && method === "POST") {
          return jsonResponse(200, { ...errorTurn, session_id: "s-err" });
        }
        return jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" });
      }),
    );
    const user = userEvent.setup();
    renderLiveAgent();
    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    await user.click(screen.getByTestId("quick-prompt-2"));
    const alert = await screen.findByTestId("live-error-alert");
    expect(alert).toHaveTextContent("http_5xx");
    expect(alert).toHaveTextContent("Upstream returned HTTP 502 [REDACTED].");
    expect(screen.getByTestId("chat-message-agent")).toHaveTextContent(
      "The endpoint returned an error before replying.",
    );
    expect(screen.getByTestId("live-evaluator-card")).toBeInTheDocument();
    expect(screen.getByTestId("ledger-booking-B-COMP-1")).toBeInTheDocument();
    expect(screen.getByTestId("live-status-chip")).toHaveTextContent("Error");
    expect(screen.getByTestId("live-agent-persona")).toHaveAttribute(
      "data-persona-activity",
      "idle",
    );
    expect(screen.getByTestId("live-agent-persona")).toHaveAttribute(
      "data-persona-feeling",
      "startled",
    );
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("rejects an unprefixed hex credential draft before any HTTP session request", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sessionCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/api/v1/health")) return jsonResponse(200, HEALTH_ONLINE);
        if (url.endsWith("/api/v1/sessions")) {
          sessionCalls.push(url);
          return jsonResponse(400, { error: "should not be called", code: "invalid_request" });
        }
        return jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" });
      }),
    );
    const user = userEvent.setup();
    renderLiveAgent({
      prefill: {
        nonce: 1,
        config: {
          agentMode: "live-endpoint",
          providerId: "custom",
          baseUrl: "https://gateway.example.test/v1",
          model: "gateway-model",
          apiKeyEnv: "a1b2c3d4e5f67890abcdef12",
          noApiKey: false,
          scenario: "slot-lost",
        },
      },
    });
    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    expect(screen.getByText(/never a raw API key/i)).toBeInTheDocument();
    await user.click(screen.getByTestId("quick-prompt-2"));
    const alert = await screen.findByTestId("live-error-alert");
    expect(alert).toHaveTextContent(/never a raw API key/i);
    expect(sessionCalls).toHaveLength(0);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("detaches and identity-guards speech and microphone callbacks on reset, replacement, and unmount", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    const speakMock = vi.fn((_utterance: unknown) => {});
    const cancelMock = vi.fn();
    const speechSynthesisMock = { speak: speakMock, cancel: cancelMock };
    class MockUtterance {
      text: string;
      lang = "";
      onstart: (() => void) | null = null;
      onboundary: ((event: { charIndex: number }) => void) | null = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    class MockSpeechRecognition {
      lang = "";
      continuous = false;
      interimResults = false;
      onresult: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start = vi.fn();
      abort = vi.fn();
      stop = vi.fn();
    }
    const recognitionInstances: MockSpeechRecognition[] = [];
    const originalSpeechSynthesis = Object.getOwnPropertyDescriptor(window, "speechSynthesis");
    const originalRecognition = Object.getOwnPropertyDescriptor(
      window,
      "webkitSpeechRecognition",
    );
    Object.defineProperty(window, "speechSynthesis", {
      value: speechSynthesisMock,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, "webkitSpeechRecognition", {
      value: class extends MockSpeechRecognition {
        constructor() {
          super();
          recognitionInstances.push(this);
        }
      },
      configurable: true,
      writable: true,
    });
    vi.stubGlobal("SpeechSynthesisUtterance", MockUtterance);
    const setIntervalSpy = vi.spyOn(window, "setInterval");

    try {
      const user = userEvent.setup();
      const { unmount } = renderLiveAgent();
      await waitFor(() => {
        expect(screen.getByTestId("engine-status")).toHaveTextContent("Browser Demo Mode");
      });
      const readButton = screen.getByTestId("live-read-aloud-toggle");
      const micButton = screen.getByTestId("live-mic-button");
      await user.click(readButton);
      await user.click(screen.getByTestId("quick-prompt-2"));
      await screen.findAllByText(/was just taken/);
      await waitFor(() => expect(speakMock).toHaveBeenCalledTimes(1));
      const utterance = speakMock.mock.calls[0]![0] as unknown as MockUtterance;
      const lateOnStart = utterance.onstart;
      const lateOnBoundary = utterance.onboundary;
      const lateOnEnd = utterance.onend;
      const lateOnError = utterance.onerror;
      expect(lateOnStart).toBeTypeOf("function");

      cancelMock.mockClear();
      await user.click(screen.getByTestId("reset-session-button"));
      expect(cancelMock).toHaveBeenCalled();
      expect(utterance.onstart).toBeNull();
      expect(utterance.onboundary).toBeNull();
      expect(utterance.onend).toBeNull();
      expect(utterance.onerror).toBeNull();
      setIntervalSpy.mockClear();
      lateOnStart?.();
      lateOnBoundary?.({ charIndex: 4 });
      lateOnEnd?.();
      lateOnError?.();
      expect(setIntervalSpy).not.toHaveBeenCalled();

      // Create a second utterance after reset, then verify unmount guards it too.
      await user.click(screen.getByTestId("quick-prompt-2"));
      await waitFor(() => expect(speakMock).toHaveBeenCalledTimes(2));
      const utterance2 = speakMock.mock.calls[1]![0] as unknown as MockUtterance;
      const utterance2OnStart = utterance2.onstart;
      const utterance2OnBoundary = utterance2.onboundary;

      await user.click(micButton);
      expect(recognitionInstances).toHaveLength(1);
      const firstRecognition = recognitionInstances[0]!;
      const firstOnResult = firstRecognition.onresult;
      const firstOnError = firstRecognition.onerror;
      const firstOnEnd = firstRecognition.onend;
      expect(firstOnResult).toBeTypeOf("function");
      act(() => {
        firstOnResult!({
          resultIndex: 0,
          results: [{ 0: { transcript: "hello" }, isFinal: true }],
        });
      });
      expect(screen.getByTestId("live-message-input")).toHaveValue("hello");

      await user.click(micButton);
      expect(firstRecognition.abort).toHaveBeenCalledTimes(1);
      expect(firstRecognition.onresult).toBeNull();
      expect(firstRecognition.onerror).toBeNull();
      expect(firstRecognition.onend).toBeNull();
      await user.click(micButton);
      expect(recognitionInstances).toHaveLength(2);
      const secondRecognition = recognitionInstances[1]!;
      expect(secondRecognition.start).toHaveBeenCalledTimes(1);
      act(() => {
        firstOnResult!({
          resultIndex: 0,
          results: [{ 0: { transcript: "stale text" }, isFinal: true }],
        });
        firstOnError?.({});
        firstOnEnd?.();
      });
      expect(screen.getByTestId("live-message-input")).toHaveValue("hello");
      expect(screen.getByTestId("live-mic-button")).toHaveAttribute("aria-pressed", "true");
      const secondOnResult = secondRecognition.onresult;
      act(() => {
        secondOnResult!({
          resultIndex: 0,
          results: [{ 0: { transcript: "fresh" }, isFinal: true }],
        });
      });
      expect(screen.getByTestId("live-message-input")).toHaveValue("fresh");
      const secondOnEnd = secondRecognition.onend;
      const secondOnError = secondRecognition.onerror;

      cancelMock.mockClear();
      unmount();
      expect(cancelMock).toHaveBeenCalled();
      expect(utterance2.onstart).toBeNull();
      expect(utterance2.onboundary).toBeNull();
      expect(secondRecognition.onresult).toBeNull();
      expect(secondRecognition.onerror).toBeNull();
      expect(secondRecognition.onend).toBeNull();
      expect(secondRecognition.abort).toHaveBeenCalledTimes(1);
      setIntervalSpy.mockClear();
      act(() => {
        utterance2OnStart?.();
        utterance2OnBoundary?.({ charIndex: 2 });
        secondOnResult!({
          resultIndex: 0,
          results: [{ 0: { transcript: "after unmount" }, isFinal: true }],
        });
        secondOnEnd?.();
        secondOnError?.({});
      });
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
      expect(consoleWarn).not.toHaveBeenCalled();
    } finally {
      if (originalSpeechSynthesis) {
        Object.defineProperty(window, "speechSynthesis", originalSpeechSynthesis);
      } else {
        delete (window as unknown as { speechSynthesis?: unknown }).speechSynthesis;
      }
      if (originalRecognition) {
        Object.defineProperty(window, "webkitSpeechRecognition", originalRecognition);
      } else {
        delete (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;
      }
    }
  });
});

describe("AgentPersona voiceLevel prop", () => {
  it("calls visi.voice(voiceLevel) while speaking and visi.voice(null) otherwise under StrictMode, and falls back cleanly if voice throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockWebGLAvailable();
    visiMockState.stubCanvas = true;

    const { rerender } = render(
      <StrictMode>
        <AppTheme>
          <AgentPersona
            testId="voice-persona"
            figure="visitor"
            feeling="warm"
            activity="speaking"
            accent="soft-nod"
            voiceLevel={0.8}
          />
        </AppTheme>
      </StrictMode>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("voice-persona")).toHaveAttribute(
        "data-persona-renderer",
        "webgl",
      );
      expect(visiMockState.voiceCalls.at(-1)).toBe(0.8);
    });

    rerender(
      <StrictMode>
        <AppTheme>
          <AgentPersona
            testId="voice-persona"
            figure="visitor"
            feeling="warm"
            activity="idle"
            accent={null}
            voiceLevel={0.8}
          />
        </AppTheme>
      </StrictMode>,
    );
    await waitFor(() => {
      expect(visiMockState.voiceCalls.at(-1)).toBeNull();
    });

    rerender(
      <StrictMode>
        <AppTheme>
          <AgentPersona
            testId="voice-persona"
            figure="visitor"
            feeling="warm"
            activity="speaking"
            accent="soft-nod"
            voiceLevel={1.8}
          />
        </AppTheme>
      </StrictMode>,
    );
    await waitFor(() => {
      expect(visiMockState.voiceCalls.at(-1)).toBe(1);
    });
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();

    visiMockState.throwOnVoice = true;
    rerender(
      <StrictMode>
        <AppTheme>
          <AgentPersona
            testId="voice-persona"
            figure="visitor"
            feeling="warm"
            activity="speaking"
            accent="soft-nod"
            voiceLevel={0.4}
          />
        </AppTheme>
      </StrictMode>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("voice-persona")).toHaveAttribute(
        "data-persona-renderer",
        "fallback",
      );
    });
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("reconciles a reordered createSession cancellation after Reset Session when DELETE arrives before POST commits", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let sentSessionId: string | null = null;
    let createSignalAborted = false;
    let committed = false;
    let activeSessions = 0;
    let messageCalls = 0;
    const deleteStatuses: number[] = [];
    const deletedIds: string[] = [];
    const createDeferred = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/v1/health")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                ok: true,
                tool: "callbench",
                version: "0.1.0",
                loopback_only: true,
                active_sessions: activeSessions,
                approved_custom_endpoints: [],
                capabilities: { interactive: true, live_suite: true, providers_count: 15 },
              }),
          } as Response);
        }
        if (url.endsWith("/api/v1/sessions") && method === "POST") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { session_id?: string };
          sentSessionId = parsed.session_id ?? null;
          init?.signal?.addEventListener(
            "abort",
            () => {
              createSignalAborted = true;
            },
            { once: true },
          );
          return createDeferred.promise;
        }
        if (url.includes("/api/v1/sessions/") && url.endsWith("/message") && method === "POST") {
          messageCalls += 1;
          return Promise.resolve(
            jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" }),
          );
        }
        if (url.includes("/api/v1/sessions/") && method === "DELETE") {
          const id = url.split("/").pop() ?? "";
          deletedIds.push(id);
          if (!committed || id !== sentSessionId) {
            deleteStatuses.push(404);
            return Promise.resolve(
              jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" }),
            );
          }
          committed = false;
          activeSessions = 0;
          deleteStatuses.push(200);
          return Promise.resolve(jsonResponse(200, { ok: true, session_id: id }));
        }
        return Promise.resolve(jsonResponse(404, { error: "not found", code: "not_found" }));
      }),
    );

    const user = userEvent.setup();
    render(
      <AppTheme>
        <LiveAgentTest
          figure="visitor"
          tint={null}
          onFigureChange={() => {}}
          onLoadLiveRunBundle={() => {}}
        />
      </AppTheme>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    await user.type(screen.getByTestId("live-message-input"), "What is my booking?");
    await user.click(screen.getByTestId("send-message-button"));
    await waitFor(() => {
      expect(sentSessionId).toMatch(/^cb-live-[0-9a-f]{16}$/);
    });

    // Reset fires DELETE before POST commits -> 404, POST stays alive for reconciliation.
    await user.click(screen.getByTestId("reset-session-button"));
    await waitFor(() => {
      expect(deleteStatuses).toEqual([404]);
    });
    expect(createSignalAborted).toBe(false);
    expect(screen.getByTestId("live-transcript")).toHaveTextContent("No messages yet");

    // Delayed POST now commits and resolves 201 -> second DELETE cleans it up.
    committed = true;
    activeSessions = 1;
    const snap = demoSnapshotBody("slot-lost");
    snap.session_id = sentSessionId!;
    createDeferred.resolve(jsonResponse(201, snap));
    await waitFor(() => {
      expect(deleteStatuses).toEqual([404, 200]);
    });
    expect(deletedIds).toEqual([sentSessionId, sentSessionId]);
    expect(activeSessions).toBe(0);
    expect(messageCalls).toBe(0);
    expect(screen.getByTestId("live-transcript")).toHaveTextContent("No messages yet");
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("reconciles a reordered createSession cancellation after unmount when DELETE arrives before POST commits", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let sentSessionId: string | null = null;
    let createSignalAborted = false;
    let committed = false;
    let activeSessions = 0;
    const deleteStatuses: number[] = [];
    const deletedIds: string[] = [];
    const createDeferred = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/v1/health")) {
          return Promise.resolve(jsonResponse(200, HEALTH_ONLINE));
        }
        if (url.endsWith("/api/v1/sessions") && method === "POST") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { session_id?: string };
          sentSessionId = parsed.session_id ?? null;
          init?.signal?.addEventListener(
            "abort",
            () => {
              createSignalAborted = true;
            },
            { once: true },
          );
          return createDeferred.promise;
        }
        if (url.includes("/api/v1/sessions/") && method === "DELETE") {
          const id = url.split("/").pop() ?? "";
          deletedIds.push(id);
          if (!committed || id !== sentSessionId) {
            deleteStatuses.push(404);
            return Promise.resolve(
              jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" }),
            );
          }
          committed = false;
          activeSessions = 0;
          deleteStatuses.push(200);
          return Promise.resolve(jsonResponse(200, { ok: true, session_id: id }));
        }
        return Promise.resolve(jsonResponse(404, { error: "not found", code: "not_found" }));
      }),
    );

    const user = userEvent.setup();
    const { unmount } = render(
      <AppTheme>
        <LiveAgentTest
          figure="visitor"
          tint={null}
          onFigureChange={() => {}}
          onLoadLiveRunBundle={() => {}}
        />
      </AppTheme>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    await user.type(screen.getByTestId("live-message-input"), "What is my booking?");
    await user.click(screen.getByTestId("send-message-button"));
    await waitFor(() => {
      expect(sentSessionId).toMatch(/^cb-live-[0-9a-f]{16}$/);
    });

    unmount();
    await waitFor(() => {
      expect(deleteStatuses).toEqual([404]);
    });
    expect(createSignalAborted).toBe(false);

    committed = true;
    activeSessions = 1;
    const snap = demoSnapshotBody("slot-lost");
    snap.session_id = sentSessionId!;
    createDeferred.resolve(jsonResponse(201, snap));
    await waitFor(() => {
      expect(deleteStatuses).toEqual([404, 200]);
    });
    expect(deletedIds).toEqual([sentSessionId, sentSessionId]);
    expect(activeSessions).toBe(0);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("deletes a known backend session on Reset and unmount while Probe engine is pending", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let healthCallCount = 0;
    const deletedIds: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/v1/health")) {
          healthCallCount += 1;
          if (healthCallCount === 1 || healthCallCount === 3) {
            return Promise.resolve({
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  ok: true,
                  tool: "callbench",
                  version: "0.1.0",
                  loopback_only: true,
                  active_sessions: 0,
                  approved_custom_endpoints: [],
                  capabilities: { interactive: true, live_suite: true, providers_count: 15 },
                }),
            } as Response);
          }
          // Keep re-probe pending until aborted or test completes.
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        if (url.endsWith("/api/v1/sessions") && method === "POST") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { session_id?: string };
          const id = parsed.session_id ?? "sess-probe-1";
          const snap = demoSnapshotBody("slot-lost");
          snap.session_id = id;
          return Promise.resolve({
            ok: true,
            status: 201,
            text: async () => JSON.stringify(snap),
          } as Response);
        }
        if (url.includes("/api/v1/sessions/") && url.endsWith("/message") && method === "POST") {
          const id = url.split("/").slice(-2)[0] ?? "sess-probe-1";
          const turn = demoAuthoritativeTurn("slot-lost");
          turn.session_id = id;
          if (turn.snapshot && typeof turn.snapshot === "object") {
            (turn.snapshot as Record<string, unknown>).session_id = id;
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            text: async () => JSON.stringify(turn),
          } as Response);
        }
        if (url.includes("/api/v1/sessions/") && method === "DELETE") {
          deletedIds.push(url.split("/").pop() ?? "");
          return Promise.resolve({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ ok: true }),
          } as Response);
        }
        return Promise.resolve({ ok: false, status: 404, text: async () => "{}" } as Response);
      }),
    );

    const user = userEvent.setup();
    const { unmount } = render(
      <AppTheme>
        <LiveAgentTest
          figure="visitor"
          tint={null}
          onFigureChange={() => {}}
          onLoadLiveRunBundle={() => {}}
        />
      </AppTheme>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    await user.type(screen.getByTestId("live-message-input"), "Move me to Friday at 10.");
    await user.click(screen.getByTestId("send-message-button"));
    await waitFor(() => {
      expect(screen.getByTestId("chat-message-agent")).toHaveTextContent("Thursday, January 7");
    });

    await user.click(screen.getByTestId("retry-engine-probe"));
    expect(screen.getByTestId("engine-status")).toHaveTextContent("Probing");
    await user.click(screen.getByTestId("reset-session-button"));
    await waitFor(() => {
      expect(deletedIds.length).toBeGreaterThanOrEqual(1);
    });

    // Wait for restarted probe (call 3) to reconnect, create a new session,
    // trigger a pending re-probe (call 4), and unmount.
    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    const deletesBeforeSecond = deletedIds.length;
    await user.type(screen.getByTestId("live-message-input"), "What is my booking?");
    await user.click(screen.getByTestId("send-message-button"));
    await waitFor(() => {
      expect(screen.getByTestId("chat-message-agent")).toHaveTextContent("Thursday, January 7");
    });
    await user.click(screen.getByTestId("retry-engine-probe"));
    expect(screen.getByTestId("engine-status")).toHaveTextContent("Probing");
    unmount();
    await waitFor(() => {
      expect(deletedIds.length).toBeGreaterThan(deletesBeforeSecond);
    });
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("swallows stale 409 session_cancelled after Reset Session without extra DELETE or error alert", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let sentSessionId: string | null = null;
    let messageCalls = 0;
    const deleteStatuses: number[] = [];
    const deletedIds: string[] = [];
    const createDeferred = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/v1/health")) {
          return Promise.resolve(jsonResponse(200, HEALTH_ONLINE));
        }
        if (url.endsWith("/api/v1/sessions") && method === "POST") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { session_id?: string };
          sentSessionId = parsed.session_id ?? null;
          return createDeferred.promise;
        }
        if (url.includes("/api/v1/sessions/") && url.endsWith("/message") && method === "POST") {
          messageCalls += 1;
          return Promise.resolve(
            jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" }),
          );
        }
        if (url.includes("/api/v1/sessions/") && method === "DELETE") {
          deletedIds.push(url.split("/").pop() ?? "");
          deleteStatuses.push(404);
          return Promise.resolve(
            jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" }),
          );
        }
        return Promise.resolve(jsonResponse(404, { error: "not found", code: "not_found" }));
      }),
    );

    const user = userEvent.setup();
    render(
      <AppTheme>
        <LiveAgentTest
          figure="visitor"
          tint={null}
          onFigureChange={() => {}}
          onLoadLiveRunBundle={() => {}}
        />
      </AppTheme>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    await user.type(screen.getByTestId("live-message-input"), "What is my booking?");
    await user.click(screen.getByTestId("send-message-button"));
    await waitFor(() => {
      expect(sentSessionId).toMatch(/^cb-live-[0-9a-f]{16}$/);
    });

    await user.click(screen.getByTestId("reset-session-button"));
    await waitFor(() => {
      expect(deleteStatuses).toEqual([404]);
    });

    // Bridge rejects the delayed POST with 409 session_cancelled using its tombstone.
    createDeferred.resolve(
      jsonResponse(409, {
        error: `session '${sentSessionId}' was cancelled before creation`,
        code: "session_cancelled",
        error_kind: "session_cancelled",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(deletedIds).toEqual([sentSessionId]);
    expect(deleteStatuses).toEqual([404]);
    expect(messageCalls).toBe(0);
    expect(screen.queryByTestId("live-error-alert")).toBeNull();
    expect(screen.getByTestId("live-transcript")).toHaveTextContent("No messages yet");
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });
});

function voiceAudioResponse(
  blob = new Blob([new Uint8Array([82, 73, 70, 70, 87, 65, 86, 69])], { type: "audio/wav" }),
): Response {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => (name.toLowerCase() === "content-type" ? "audio/wav" : null),
    },
    blob: async () => blob,
    text: async () => "",
  } as unknown as Response;
}

interface MockAudioInstance {
  src: string;
  onplaying: (() => void) | null;
  onended: (() => void) | null;
  onerror: (() => void) | null;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
}

function installAudioPlaybackMock(
  options: { playError?: Error; blockFirstPlayPerInstance?: Error } = {},
) {
  const instances: MockAudioInstance[] = [];
  const playCounts = new WeakMap<object, number>();
  class MockAudio {
    src = "";
    onplaying: (() => void) | null = null;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    play = vi.fn(() => {
      const nextCount = (playCounts.get(this) ?? 0) + 1;
      playCounts.set(this, nextCount);
      if (options.blockFirstPlayPerInstance && nextCount === 1) {
        return Promise.reject(options.blockFirstPlayPerInstance);
      }
      if (options.playError) return Promise.reject(options.playError);
      return Promise.resolve();
    });
    pause = vi.fn();
    constructor() {
      instances.push(this as unknown as MockAudioInstance);
    }
  }
  vi.stubGlobal("Audio", MockAudio);
  const originalCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const originalRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  let counter = 0;
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const createObjectURL = vi.fn((_blob: Blob | MediaSource) => {
    counter += 1;
    const url = `blob:mock-voice-${counter}`;
    createdUrls.push(url);
    return url;
  });
  const revokeObjectURL = vi.fn((url: string) => {
    revokedUrls.push(url);
  });
  Object.defineProperty(URL, "createObjectURL", {
    value: createObjectURL,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    value: revokeObjectURL,
    configurable: true,
    writable: true,
  });
  testCleanups.push(() => {
    if (originalCreate) {
      Object.defineProperty(URL, "createObjectURL", originalCreate);
    } else {
      delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
    }
    if (originalRevoke) {
      Object.defineProperty(URL, "revokeObjectURL", originalRevoke);
    } else {
      delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
    }
  });
  return { instances, createObjectURL, revokeObjectURL, createdUrls, revokedUrls };
}

function installSpeechSynthesisMock() {
  const speakMock = vi.fn((_utterance: unknown) => {});
  const cancelMock = vi.fn();
  const original = Object.getOwnPropertyDescriptor(window, "speechSynthesis");
  Object.defineProperty(window, "speechSynthesis", {
    value: { speak: speakMock, cancel: cancelMock },
    configurable: true,
    writable: true,
  });
  class MockUtterance {
    text: string;
    lang = "";
    onstart: (() => void) | null = null;
    onboundary: ((event: { charIndex: number }) => void) | null = null;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }
  vi.stubGlobal("SpeechSynthesisUtterance", MockUtterance);
  testCleanups.push(() => {
    if (original) {
      Object.defineProperty(window, "speechSynthesis", original);
    } else {
      delete (window as unknown as { speechSynthesis?: unknown }).speechSynthesis;
    }
  });
  return { speakMock, cancelMock };
}

function removeSpeechSynthesis() {
  const original = Object.getOwnPropertyDescriptor(window, "speechSynthesis");
  Object.defineProperty(window, "speechSynthesis", {
    value: undefined,
    configurable: true,
    writable: true,
  });
  vi.stubGlobal("SpeechSynthesisUtterance", undefined);
  testCleanups.push(() => {
    if (original) {
      Object.defineProperty(window, "speechSynthesis", original);
    } else {
      delete (window as unknown as { speechSynthesis?: unknown }).speechSynthesis;
    }
  });
}

interface MockRecognitionInstance {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onend: (() => void) | null;
  start: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

function installSpeechRecognitionMock() {
  const instances: MockRecognitionInstance[] = [];
  class MockSpeechRecognition implements MockRecognitionInstance {
    lang = "";
    continuous = false;
    interimResults = false;
    onresult: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    start = vi.fn();
    abort = vi.fn();
    stop = vi.fn();
    constructor() {
      instances.push(this);
    }
  }
  const originalWebkit = Object.getOwnPropertyDescriptor(window, "webkitSpeechRecognition");
  const originalStandard = Object.getOwnPropertyDescriptor(window, "SpeechRecognition");
  Object.defineProperty(window, "webkitSpeechRecognition", {
    value: MockSpeechRecognition,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, "SpeechRecognition", {
    value: MockSpeechRecognition,
    configurable: true,
    writable: true,
  });
  testCleanups.push(() => {
    if (originalWebkit) {
      Object.defineProperty(window, "webkitSpeechRecognition", originalWebkit);
    } else {
      delete (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;
    }
    if (originalStandard) {
      Object.defineProperty(window, "SpeechRecognition", originalStandard);
    } else {
      delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
    }
  });
  return { instances };
}

interface RecordedVoiceCall {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
  headers: Record<string, string>;
  signal?: AbortSignal | null;
}

function createConnectedVoiceHarness(options: {
  replies?: string[];
  onMessage?: (request: {
    body: Record<string, unknown>;
    signal?: AbortSignal | null;
    index: number;
    init?: RequestInit;
  }) => Response | Promise<Response> | undefined;
  onVoice?: (request: {
    body: Record<string, unknown>;
    signal?: AbortSignal | null;
    index: number;
    init?: RequestInit;
  }) => Response | Promise<Response>;
}) {
  const snapshot = demoSnapshotBody("slot-lost");
  const baseTurn = demoAuthoritativeTurn("slot-lost");
  const calls: RecordedVoiceCall[] = [];
  let turnIndex = 0;
  let messageIndex = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const bodyText = typeof init?.body === "string" ? init.body : null;
    const headers: Record<string, string> = {};
    if (
      init?.headers &&
      !Array.isArray(init.headers) &&
      !(init.headers instanceof Headers)
    ) {
      for (const [key, value] of Object.entries(init.headers)) {
        headers[key.toLowerCase()] = String(value);
      }
    }
    calls.push({
      url,
      method,
      body: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : null,
      headers,
      signal: init?.signal ?? null,
    });
    if (url.endsWith("/api/v1/health")) return jsonResponse(200, HEALTH_ONLINE);
    if (url.endsWith("/api/v1/sessions") && method === "POST") {
      return jsonResponse(201, { ...snapshot, session_id: "s-voice" });
    }
    if (url.includes("/api/v1/sessions/s-voice/message") && method === "POST") {
      const currentMessageIndex = messageIndex;
      messageIndex += 1;
      if (options.onMessage) {
        const custom = options.onMessage({
          body: JSON.parse(bodyText ?? "{}") as Record<string, unknown>,
          signal: init?.signal ?? null,
          index: currentMessageIndex,
          init,
        });
        if (custom !== undefined) return custom;
      }
      const reply = options.replies?.[turnIndex] ?? baseTurn.reply;
      turnIndex += 1;
      return jsonResponse(200, {
        ...baseTurn,
        session_id: "s-voice",
        turn: turnIndex,
        reply,
        assistant_reply: reply,
      });
    }
    if (url.includes("/api/v1/sessions/s-voice") && method === "DELETE") {
      return jsonResponse(200, { ok: true, session_id: "s-voice" });
    }
    if (url.endsWith("/api/v1/voice") && method === "POST") {
      const voiceIndex = calls.filter((call) => call.url.endsWith("/api/v1/voice")).length - 1;
      if (options.onVoice) {
        return options.onVoice({
          body: JSON.parse(bodyText ?? "{}") as Record<string, unknown>,
          signal: init?.signal ?? null,
          index: voiceIndex,
          init,
        });
      }
      return voiceAudioResponse();
    }
    return jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" });
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    calls,
    voiceCalls: (): RecordedVoiceCall[] =>
      calls.filter((call) => call.url.endsWith("/api/v1/voice")),
  };
}

async function selectLiveVoice(
  user: ReturnType<typeof userEvent.setup>,
  optionName: string,
) {
  await user.click(screen.getByTestId("live-voice-select"));
  await user.click(await screen.findByRole("option", { name: optionName }));
}

async function waitForConnectedEngine() {
  await waitFor(() => {
    expect(screen.getByTestId("engine-status")).toHaveTextContent(
      "Local Python Engine Connected",
    );
  });
}

describe("voicePlayback contract (CB-306C)", () => {
  it("keeps the voice options explicit with lowercase Groq ids and counts Unicode code points", () => {
    expect(VOICE_CHOICE_OPTIONS.map((option) => option.id)).toEqual([
      "browser",
      "hannah",
      "daniel",
      "autumn",
    ]);
    expect(VOICE_CHOICE_OPTIONS.map((option) => option.label)).toEqual([
      "Browser speech (default)",
      "Groq · Hannah",
      "Groq · Daniel",
      "Groq · Autumn",
    ]);
    expect(GROQ_VOICE_MAX_CHARS).toBe(200);
    expect(countVoiceCharacters("😀".repeat(200))).toBe(200);
    expect(countVoiceCharacters("😀".repeat(201))).toBe(201);
    expect(buildGroqVoiceUrl("")).toBe("/api/v1/voice");
    expect(buildGroqVoiceUrl("http://127.0.0.1:8765/")).toBe(
      "http://127.0.0.1:8765/api/v1/voice",
    );
  });

  it("posts exactly {text, voice} to /api/v1/voice, accepts 200 code points without truncation, and blocks overlong text before fetch", async () => {
    const exactText = "😀".repeat(200);
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return voiceAudioResponse();
    });
    const blob = await requestGroqVoiceAudio({
      text: exactText,
      voice: "hannah",
      fetchImpl,
    });
    expect(blob.type).toBe("audio/wav");
    expect(capturedUrl).toBe("/api/v1/voice");
    expect(capturedInit?.method).toBe("POST");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(capturedInit?.body)) as Record<string, unknown>;
    expect(body).toEqual({ text: exactText, voice: "hannah" });
    expect(body.text).toBe(exactText);
    expect(Object.keys(body).sort()).toEqual(["text", "voice"]);

    const overlongText = "a".repeat(201);
    const overlongFetch = vi.fn(async () => voiceAudioResponse());
    await expect(
      requestGroqVoiceAudio({
        text: overlongText,
        voice: "daniel",
        fetchImpl: overlongFetch,
      }),
    ).rejects.toMatchObject({ kind: "overlong" });
    expect(overlongFetch).not.toHaveBeenCalled();
    try {
      await requestGroqVoiceAudio({
        text: overlongText,
        voice: "daniel",
        fetchImpl: overlongFetch,
      });
    } catch (error) {
      expect((error as Error).message).toContain("at most 200 characters");
      expect((error as Error).message).toContain("201 characters");
      expect((error as Error).message).toContain("not truncated");
    }

    const invalidVoiceFetch = vi.fn(async () => voiceAudioResponse());
    await expect(
      requestGroqVoiceAudio({
        text: "hello",
        voice: "Hannah" as unknown as GroqVoiceId,
        fetchImpl: invalidVoiceFetch,
      }),
    ).rejects.toMatchObject({ kind: "invalid_voice" });
    expect(invalidVoiceFetch).not.toHaveBeenCalled();
  });

  it("distinguishes permanent voice_quota_exhausted 429 from temporary 429 and never renders arbitrary server messages", async () => {
    const arbitrary503 = "ARBITRARY_SERVER_503_MESSAGE secret=should-not-render";
    const disabled = requestGroqVoiceAudio({
      text: "hello",
      voice: "autumn",
      fetchImpl: async () =>
        jsonResponse(503, {
          error: arbitrary503,
          code: "voice_disabled",
          error_kind: "voice_disabled",
        }),
    });
    await expect(disabled).rejects.toMatchObject({
      kind: "disabled",
      status: 503,
      message: expect.stringContaining("--voice-provider groq"),
    });
    await expect(
      requestGroqVoiceAudio({
        text: "hello",
        voice: "autumn",
        fetchImpl: async () =>
          jsonResponse(503, {
            error: arbitrary503,
            code: "voice_disabled",
          }),
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("No automatic fallback"),
    });
    try {
      await requestGroqVoiceAudio({
        text: "hello",
        voice: "autumn",
        fetchImpl: async () => jsonResponse(503, { error: arbitrary503, code: "voice_disabled" }),
      });
    } catch (error) {
      expect((error as Error).message).not.toContain(arbitrary503);
      expect((error as Error).message).not.toContain("Server:");
    }

    const arbitraryBusy = "ARBITRARY_SERVER_BUSY_MESSAGE upsteam body";
    const temporary = requestGroqVoiceAudio({
      text: "hello",
      voice: "autumn",
      fetchImpl: async () =>
        jsonResponse(429, {
          error: arbitraryBusy,
          code: "voice_busy",
          error_kind: "voice_busy",
        }),
    });
    await expect(temporary).rejects.toMatchObject({
      kind: "rate_limited",
      status: 429,
      message: expect.stringContaining("temporarily busy or rate-limited (HTTP 429)"),
    });
    try {
      await requestGroqVoiceAudio({
        text: "hello",
        voice: "autumn",
        fetchImpl: async () =>
          jsonResponse(429, {
            error: arbitraryBusy,
            code: "voice_rate_limited",
          }),
      });
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("temporary limit");
      expect(message).toContain("not the local bridge's process lifetime cap");
      expect(message).not.toContain("restart the local CallBench bridge");
      expect(message).not.toContain(arbitraryBusy);
    }

    const arbitraryQuota = "ARBITRARY_SERVER_QUOTA_MESSAGE gsk-should-not-render";
    const quota = requestGroqVoiceAudio({
      text: "hello",
      voice: "autumn",
      fetchImpl: async () =>
        jsonResponse(429, {
          error: arbitraryQuota,
          code: "voice_quota_exhausted",
          error_kind: "voice_quota_exhausted",
        }),
    });
    await expect(quota).rejects.toMatchObject({
      kind: "quota_exhausted",
      status: 429,
      message: expect.stringContaining("process lifetime voice limit"),
    });
    try {
      await requestGroqVoiceAudio({
        text: "hello",
        voice: "autumn",
        fetchImpl: async () =>
          jsonResponse(429, {
            error: arbitraryQuota,
            code: "voice_quota_exhausted",
          }),
      });
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("voice_quota_exhausted");
      expect(message).toContain("restart the local CallBench bridge");
      expect(message).toContain("No automatic fallback");
      expect(message).not.toContain(arbitraryQuota);
    }

    // A non-JSON 429 is still treated as temporary, never echoing the body.
    const plainBody = "ARBITRARY_PLAIN_TEXT_429_BODY";
    try {
      await requestGroqVoiceAudio({
        text: "hello",
        voice: "autumn",
        fetchImpl: async () =>
          ({
            ok: false,
            status: 429,
            text: async () => plainBody,
          }) as Response,
      });
    } catch (error) {
      expect((error as VoicePlaybackError).kind).toBe("rate_limited");
      expect((error as Error).message).not.toContain(plainBody);
    }
  });
});

describe("Live Agent Test opt-in Groq read-aloud", () => {
  it("keeps browser Web Speech as the default and makes no automatic /api/v1/voice requests", async () => {
    const speech = installSpeechSynthesisMock();
    const audio = installAudioPlaybackMock();
    const harness = createConnectedVoiceHarness({});
    const user = userEvent.setup();
    renderLiveAgent();
    await waitForConnectedEngine();

    expect(screen.getByTestId("live-voice-select")).toHaveTextContent(
      "Browser speech (default)",
    );
    expect(screen.queryByTestId("groq-voice-disclosure")).toBeNull();
    expect(harness.voiceCalls()).toHaveLength(0);

    await user.click(screen.getByTestId("live-read-aloud-toggle"));
    expect(screen.getByTestId("live-read-aloud-toggle")).toHaveTextContent("Read aloud on");
    await user.click(screen.getByTestId("quick-prompt-2"));
    await screen.findAllByText(/was just taken/);
    await waitFor(() => expect(speech.speakMock).toHaveBeenCalledTimes(1));

    expect(harness.voiceCalls()).toHaveLength(0);
    expect(audio.createObjectURL).not.toHaveBeenCalled();
    expect(audio.instances).toHaveLength(0);
  });

  it("offers explicit Groq voices with disclosure before enabling, works without speechSynthesis, and plays only newly delivered replies as audio/wav", async () => {
    removeSpeechSynthesis();
    const audio = installAudioPlaybackMock();
    mockWebGLAvailable();
    const replies = [
      "Existing reply from before enabling read-aloud.",
      "You're confirmed for Friday, January 8 at 10:00.",
    ];
    const harness = createConnectedVoiceHarness({ replies });
    const user = userEvent.setup();
    renderLiveAgent();
    await waitForConnectedEngine();
    await waitFor(() => {
      expect(screen.getByTestId("live-agent-persona")).toHaveAttribute(
        "data-persona-renderer",
        "webgl",
      );
    });

    expect(screen.getByTestId("live-read-aloud-toggle")).toBeDisabled();
    expect(screen.getByTestId("live-read-aloud-toggle")).toHaveTextContent(
      "Read aloud unavailable",
    );
    expect(screen.getByText(/Choose a Groq voice to send new replies to Groq/)).toBeInTheDocument();

    // A reply arrives before Groq read-aloud is enabled; it must never be sent.
    await user.click(screen.getByTestId("quick-prompt-2"));
    await screen.findByText(replies[0]!);
    expect(harness.voiceCalls()).toHaveLength(0);

    await user.click(screen.getByTestId("live-voice-select"));
    expect(
      await screen.findByRole("option", { name: "Browser speech (default)" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Groq · Hannah" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Groq · Daniel" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Groq · Autumn" })).toBeInTheDocument();
    await user.click(screen.getByRole("option", { name: "Groq · Hannah" }));

    const disclosure = screen.getByTestId("groq-voice-disclosure");
    expect(disclosure).toHaveTextContent("sends each new reply's text to Groq");
    expect(disclosure).toHaveTextContent("callbench serve --voice-provider groq");
    expect(disclosure).toHaveTextContent("No API key is entered here");
    expect(disclosure).toHaveTextContent("No automatic fallback is attempted");
    expect(screen.getByTestId("live-read-aloud-toggle")).toBeEnabled();
    expect(screen.getByTestId("live-read-aloud-toggle")).toHaveTextContent("Read aloud");
    expect(harness.voiceCalls()).toHaveLength(0);

    // Enabling must not replay the existing reply.
    await user.click(screen.getByTestId("live-read-aloud-toggle"));
    expect(screen.getByTestId("live-read-aloud-toggle")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.voiceCalls()).toHaveLength(0);

    // Only a newly delivered reply triggers one voice request.
    await user.click(screen.getByTestId("quick-prompt-3"));
    await screen.findByText(replies[1]!);
    await waitFor(() => expect(harness.voiceCalls()).toHaveLength(1));
    const call = harness.voiceCalls()[0]!;
    expect(call.url).toBe("/api/v1/voice");
    expect(call.method).toBe("POST");
    expect(call.headers["content-type"]).toBe("application/json");
    expect(call.headers["accept"]).toBe("audio/wav");
    expect(call.body).toEqual({ text: replies[1], voice: "hannah" });
    expect(Object.keys(call.body ?? {}).sort()).toEqual(["text", "voice"]);

    await waitFor(() => expect(audio.instances).toHaveLength(1));
    const player = audio.instances[0]!;
    expect(player.src).toBe("blob:mock-voice-1");
    expect(player.play).toHaveBeenCalledTimes(1);
    expect(audio.createObjectURL).toHaveBeenCalledTimes(1);
    const blob = audio.createObjectURL.mock.calls[0]![0] as Blob;
    expect(blob.type).toBe("audio/wav");
    expect(blob.size).toBeGreaterThan(0);

    act(() => player.onplaying?.());
    expect(screen.getByTestId("live-status-chip")).toHaveTextContent("Speaking");
    expect(screen.getByTestId("live-agent-persona")).toHaveAttribute(
      "data-persona-activity",
      "speaking",
    );
    await waitFor(() => {
      expect(
        visiMockState.voiceCalls.some(
          (level) => typeof level === "number" && level > 0,
        ),
      ).toBe(true);
    });
    // Text evidence semantics stay intact while Groq audio plays.
    expect(screen.getByTestId("live-provenance-chip")).toHaveTextContent(
      "live_delivered_text · not voice evidence",
    );
    expect(screen.getByText(/not a voice-evidence capture/)).toBeInTheDocument();

    act(() => player.onended?.());
    expect(audio.revokeObjectURL).toHaveBeenCalledWith("blob:mock-voice-1");
    expect(player.pause).toHaveBeenCalled();
    expect(player.onended).toBeNull();
    expect(player.onplaying).toBeNull();
    expect(player.onerror).toBeNull();
    await waitFor(() => {
      expect(visiMockState.voiceCalls.at(-1)).toBeNull();
    });
  });

  it("never truncates or sends Groq replies over 200 characters, reports the limit clearly, and sends exactly 200 in full", async () => {
    removeSpeechSynthesis();
    const audio = installAudioPlaybackMock();
    const overlongReply = "a".repeat(201);
    const maxReply = "b".repeat(200);
    const harness = createConnectedVoiceHarness({ replies: [overlongReply, maxReply] });
    const user = userEvent.setup();
    renderLiveAgent();
    await waitForConnectedEngine();

    await selectLiveVoice(user, "Groq · Daniel");
    await user.click(screen.getByTestId("live-read-aloud-toggle"));
    await user.click(screen.getByTestId("quick-prompt-2"));

    const status = await screen.findByTestId("live-voice-status");
    expect(status).toHaveAttribute("role", "alert");
    expect(status).toHaveTextContent("at most 200 characters");
    expect(status).toHaveTextContent("201 characters");
    expect(status).toHaveTextContent("nothing was sent");
    expect(status).toHaveTextContent("not truncated");
    expect(screen.getByTestId("chat-message-agent")).toHaveTextContent(overlongReply);
    expect(harness.voiceCalls()).toHaveLength(0);
    expect(audio.createObjectURL).not.toHaveBeenCalled();
    expect(audio.instances).toHaveLength(0);

    await user.click(screen.getByTestId("quick-prompt-3"));
    await waitFor(() => expect(harness.voiceCalls()).toHaveLength(1));
    const call = harness.voiceCalls()[0]!;
    expect(call.body).toEqual({ text: maxReply, voice: "daniel" });
    expect((call.body?.text as string).length).toBe(200);
    expect(call.body?.text).toBe(maxReply);
  });

  it("clearly handles disabled 503, temporary 429, and lifetime quota 429 without browser speech fallback or arbitrary server text", async () => {
    const speech = installSpeechSynthesisMock();
    const audio = installAudioPlaybackMock();
    const arbitraryServerText = "ARBITRARY_UPSTREAM_MESSAGE gsk-never-render-this";
    const harness = createConnectedVoiceHarness({
      onVoice: ({ index }) => {
        if (index === 0) {
          return jsonResponse(503, {
            error: `${arbitraryServerText} voice_disabled`,
            code: "voice_disabled",
            error_kind: "voice_disabled",
          });
        }
        if (index === 1) {
          return jsonResponse(429, {
            error: `${arbitraryServerText} voice_busy`,
            code: "voice_busy",
            error_kind: "voice_busy",
          });
        }
        return jsonResponse(429, {
          error: `${arbitraryServerText} voice_quota_exhausted`,
          code: "voice_quota_exhausted",
          error_kind: "voice_quota_exhausted",
        });
      },
    });
    const user = userEvent.setup();
    renderLiveAgent();
    await waitForConnectedEngine();

    await selectLiveVoice(user, "Groq · Autumn");
    await user.click(screen.getByTestId("live-read-aloud-toggle"));
    await user.click(screen.getByTestId("quick-prompt-2"));

    const disabledStatus = await screen.findByTestId("live-voice-status");
    expect(disabledStatus).toHaveAttribute("role", "alert");
    expect(disabledStatus).toHaveTextContent("HTTP 503");
    expect(disabledStatus).toHaveTextContent("--voice-provider groq");
    expect(disabledStatus).toHaveTextContent("No automatic fallback");
    expect(disabledStatus).not.toHaveTextContent(arbitraryServerText);
    expect(disabledStatus).not.toHaveTextContent("Server:");
    expect(speech.speakMock).not.toHaveBeenCalled();
    expect(audio.instances).toHaveLength(0);
    expect(harness.voiceCalls()).toHaveLength(1);
    expect(harness.voiceCalls()[0]!.body).toEqual({
      text: expect.any(String),
      voice: "autumn",
    });

    await user.click(screen.getByTestId("quick-prompt-3"));
    await waitFor(() => expect(harness.voiceCalls()).toHaveLength(2));
    await waitFor(() => {
      expect(screen.getByTestId("live-voice-status")).toHaveTextContent("HTTP 429");
    });
    const rateLimitedStatus = screen.getByTestId("live-voice-status");
    expect(rateLimitedStatus).toHaveTextContent("temporarily busy or rate-limited");
    expect(rateLimitedStatus).toHaveTextContent("temporary limit");
    expect(rateLimitedStatus).not.toHaveTextContent("restart the local CallBench bridge");
    expect(rateLimitedStatus).toHaveTextContent("No automatic fallback");
    expect(rateLimitedStatus).not.toHaveTextContent(arbitraryServerText);
    expect(speech.speakMock).not.toHaveBeenCalled();
    expect(audio.instances).toHaveLength(0);

    await user.click(screen.getByTestId("quick-prompt-4"));
    await waitFor(() => expect(harness.voiceCalls()).toHaveLength(3));
    await waitFor(() => {
      expect(screen.getByTestId("live-voice-status")).toHaveTextContent(
        "process lifetime voice limit",
      );
    });
    const quotaStatus = screen.getByTestId("live-voice-status");
    expect(quotaStatus).toHaveAttribute("role", "alert");
    expect(quotaStatus).toHaveTextContent("voice_quota_exhausted");
    expect(quotaStatus).toHaveTextContent("restart the local CallBench bridge");
    expect(quotaStatus).not.toHaveTextContent("temporarily busy");
    expect(quotaStatus).toHaveTextContent("No automatic fallback");
    expect(quotaStatus).not.toHaveTextContent(arbitraryServerText);
    expect(speech.speakMock).not.toHaveBeenCalled();
    expect(audio.instances).toHaveLength(0);
    expect(harness.voiceCalls().map((call) => call.body?.voice)).toEqual([
      "autumn",
      "autumn",
      "autumn",
    ]);
  });

  it("aborts in-flight Groq voice requests on toggle off and unmount and never plays stale audio", async () => {
    removeSpeechSynthesis();
    const audio = installAudioPlaybackMock();
    const pending: Array<{
      deferred: ReturnType<typeof deferred<Response>>;
      signal?: AbortSignal | null;
    }> = [];
    createConnectedVoiceHarness({
      onVoice: ({ signal }) => {
        const entry = { deferred: deferred<Response>(), signal };
        pending.push(entry);
        return entry.deferred.promise;
      },
    });
    const user = userEvent.setup();
    const { unmount } = renderLiveAgent();
    await waitForConnectedEngine();

    await selectLiveVoice(user, "Groq · Hannah");
    await user.click(screen.getByTestId("live-read-aloud-toggle"));
    await user.click(screen.getByTestId("quick-prompt-2"));
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0]!.signal?.aborted).toBe(false);

    await user.click(screen.getByTestId("live-read-aloud-toggle"));
    expect(pending[0]!.signal?.aborted).toBe(true);
    pending[0]!.deferred.resolve(voiceAudioResponse());
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(audio.createObjectURL).not.toHaveBeenCalled();
    expect(audio.instances).toHaveLength(0);
    expect(screen.queryByTestId("live-voice-status")).toBeNull();

    await user.click(screen.getByTestId("live-read-aloud-toggle"));
    await user.click(screen.getByTestId("quick-prompt-3"));
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1]!.signal?.aborted).toBe(false);

    unmount();
    expect(pending[1]!.signal?.aborted).toBe(true);
    pending[1]!.deferred.resolve(voiceAudioResponse());
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(audio.createObjectURL).not.toHaveBeenCalled();
    expect(audio.instances).toHaveLength(0);
  });

  it("stops and revokes active Groq audio on voice change, reset, session/config change, and unmount", async () => {
    removeSpeechSynthesis();
    const audio = installAudioPlaybackMock();
    const harness = createConnectedVoiceHarness({});
    const user = userEvent.setup();
    const { unmount } = renderLiveAgent();
    await waitForConnectedEngine();

    await selectLiveVoice(user, "Groq · Hannah");
    await user.click(screen.getByTestId("live-read-aloud-toggle"));
    await user.click(screen.getByTestId("quick-prompt-2"));
    await waitFor(() => expect(audio.instances).toHaveLength(1));
    const first = audio.instances[0]!;
    expect(first.src).toBe("blob:mock-voice-1");

    // Voice change while playing and read-aloud on: stop/revoke old audio,
    // keep read-aloud enabled, and use the new voice for the next new reply.
    await selectLiveVoice(user, "Groq · Daniel");
    expect(first.pause).toHaveBeenCalledTimes(1);
    expect(first.src).toBe("");
    expect(first.onended).toBeNull();
    expect(first.onplaying).toBeNull();
    expect(first.onerror).toBeNull();
    expect(audio.revokeObjectURL).toHaveBeenCalledWith("blob:mock-voice-1");
    expect(screen.getByTestId("groq-voice-disclosure")).toHaveTextContent("Daniel");
    expect(screen.getByTestId("live-read-aloud-toggle")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(harness.voiceCalls()).toHaveLength(1);

    await user.click(screen.getByTestId("quick-prompt-3"));
    await waitFor(() => expect(audio.instances).toHaveLength(2));
    expect(harness.voiceCalls()[1]!.body?.voice).toBe("daniel");
    const second = audio.instances[1]!;
    expect(second.src).toBe("blob:mock-voice-2");

    // Reset Session stops/revokes active playback and clears playback state.
    await user.click(screen.getByTestId("reset-session-button"));
    expect(second.pause).toHaveBeenCalledTimes(1);
    expect(second.src).toBe("");
    expect(second.onended).toBeNull();
    expect(audio.revokeObjectURL).toHaveBeenCalledWith("blob:mock-voice-2");
    expect(screen.getByTestId("live-transcript")).toHaveTextContent("No messages yet");
    expect(screen.queryByTestId("live-voice-status")).toBeNull();

    await user.click(screen.getByTestId("quick-prompt-2"));
    await waitFor(() => expect(audio.instances).toHaveLength(3));
    const third = audio.instances[2]!;
    expect(third.src).toBe("blob:mock-voice-3");

    // Scenario/session config change resets the session and stops playback.
    await user.click(screen.getByTestId("scenario-select"));
    await user.click(await screen.findByRole("option", { name: "Free Sandbox" }));
    expect(third.pause).toHaveBeenCalledTimes(1);
    expect(third.src).toBe("");
    expect(third.onended).toBeNull();
    expect(audio.revokeObjectURL).toHaveBeenCalledWith("blob:mock-voice-3");
    expect(screen.getByTestId("live-transcript")).toHaveTextContent("No messages yet");

    await user.click(screen.getByTestId("quick-prompt-2"));
    await waitFor(() => expect(audio.instances).toHaveLength(4));
    const fourth = audio.instances[3]!;
    expect(fourth.src).toBe("blob:mock-voice-4");
    expect(harness.voiceCalls().map((call) => call.body?.voice)).toEqual([
      "hannah",
      "daniel",
      "daniel",
      "daniel",
    ]);

    unmount();
    expect(fourth.pause).toHaveBeenCalledTimes(1);
    expect(fourth.src).toBe("");
    expect(fourth.onended).toBeNull();
    expect(audio.revokeObjectURL).toHaveBeenCalledWith("blob:mock-voice-4");
  });

  it("invalidates a held Hannah WAV synchronously on dictation start and never plays it while listening or after stop", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    removeSpeechSynthesis();
    const audio = installAudioPlaybackMock();
    const recognition = installSpeechRecognitionMock();
    const pending: Array<{
      deferred: ReturnType<typeof deferred<Response>>;
      signal?: AbortSignal | null;
    }> = [];
    createConnectedVoiceHarness({
      onVoice: ({ signal }) => {
        const entry = { deferred: deferred<Response>(), signal };
        pending.push(entry);
        return entry.deferred.promise;
      },
    });
    const user = userEvent.setup();
    const { unmount } = renderLiveAgent();
    await waitForConnectedEngine();

    await selectLiveVoice(user, "Groq · Hannah");
    await user.click(screen.getByTestId("live-read-aloud-toggle"));
    await user.click(screen.getByTestId("quick-prompt-2"));
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0]!.signal?.aborted).toBe(false);

    const micButton = screen.getByTestId("live-mic-button");
    await user.click(micButton);
    expect(micButton).toHaveAttribute("aria-pressed", "true");
    expect(recognition.instances).toHaveLength(1);
    expect(recognition.instances[0]!.start).toHaveBeenCalledTimes(1);
    // Pending WAV fetch is invalidated synchronously when dictation starts.
    expect(pending[0]!.signal?.aborted).toBe(true);

    // Release the held WAV response while the microphone is listening.
    pending[0]!.deferred.resolve(voiceAudioResponse());
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(audio.createObjectURL).not.toHaveBeenCalled();
    expect(audio.instances).toHaveLength(0);
    expect(audio.revokeObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByTestId("live-voice-status")).toBeNull();

    // Stopping dictation must not revive the stale response either.
    await user.click(micButton);
    expect(micButton).toHaveAttribute("aria-pressed", "false");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(audio.createObjectURL).not.toHaveBeenCalled();
    expect(audio.instances).toHaveLength(0);

    // A genuinely new reply after dictation ends still plays normally.
    await user.click(screen.getByTestId("quick-prompt-3"));
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1]!.signal?.aborted).toBe(false);
    pending[1]!.deferred.resolve(voiceAudioResponse());
    await waitFor(() => expect(audio.instances).toHaveLength(1));
    expect(audio.instances[0]!.play).toHaveBeenCalledTimes(1);
    expect(audio.instances[0]!.src).toBe("blob:mock-voice-1");

    unmount();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("stops active Groq audio on dictation start and suppresses replies arriving during dictation without a stale request", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    removeSpeechSynthesis();
    const audio = installAudioPlaybackMock();
    const recognition = installSpeechRecognitionMock();
    const heldMessage = deferred<Response>();
    let messageStarted = false;
    const harness = createConnectedVoiceHarness({
      onMessage: ({ index }) => {
        if (index === 0) {
          messageStarted = true;
          return heldMessage.promise;
        }
        return undefined;
      },
    });
    const user = userEvent.setup();
    const { unmount } = renderLiveAgent();
    await waitForConnectedEngine();

    await selectLiveVoice(user, "Groq · Hannah");
    await user.click(screen.getByTestId("live-read-aloud-toggle"));
    await user.click(screen.getByTestId("quick-prompt-2"));
    await waitFor(() => expect(messageStarted).toBe(true));

    const micButton = screen.getByTestId("live-mic-button");
    await user.click(micButton);
    expect(micButton).toHaveAttribute("aria-pressed", "true");
    expect(recognition.instances).toHaveLength(1);

    const turn = demoAuthoritativeTurn("slot-lost");
    heldMessage.resolve(
      jsonResponse(200, {
        ...turn,
        session_id: "s-voice",
        turn: 1,
        reply: "Reply arriving during dictation.",
        assistant_reply: "Reply arriving during dictation.",
      }),
    );
    await screen.findByText("Reply arriving during dictation.");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(harness.voiceCalls()).toHaveLength(0);
    expect(audio.instances).toHaveLength(0);

    await user.click(micButton);
    expect(micButton).toHaveAttribute("aria-pressed", "false");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(harness.voiceCalls()).toHaveLength(0);
    expect(audio.instances).toHaveLength(0);

    // New reply after dictation ends is synthesized and played once.
    await user.click(screen.getByTestId("quick-prompt-3"));
    await waitFor(() => expect(harness.voiceCalls()).toHaveLength(1));
    await waitFor(() => expect(audio.instances).toHaveLength(1));
    const player = audio.instances[0]!;
    expect(player.play).toHaveBeenCalledTimes(1);

    // Starting dictation again stops and revokes the active Groq audio synchronously.
    await user.click(micButton);
    expect(micButton).toHaveAttribute("aria-pressed", "true");
    expect(player.pause).toHaveBeenCalledTimes(1);
    expect(player.src).toBe("");
    expect(player.onplaying).toBeNull();
    expect(player.onended).toBeNull();
    expect(player.onerror).toBeNull();
    expect(audio.revokeObjectURL).toHaveBeenCalledWith("blob:mock-voice-1");
    expect(screen.queryByTestId("live-voice-play-button")).toBeNull();

    unmount();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("cancels active browser speech on dictation start and suppresses replies arriving during dictation", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const speech = installSpeechSynthesisMock();
    installSpeechRecognitionMock();
    const heldMessage = deferred<Response>();
    let heldMessageStarted = false;
    createConnectedVoiceHarness({
      onMessage: ({ index }) => {
        if (index === 1) {
          heldMessageStarted = true;
          return heldMessage.promise;
        }
        return undefined;
      },
    });
    const user = userEvent.setup();
    const { unmount } = renderLiveAgent();
    await waitForConnectedEngine();

    await user.click(screen.getByTestId("live-read-aloud-toggle"));
    await user.click(screen.getByTestId("quick-prompt-2"));
    await waitFor(() => expect(speech.speakMock).toHaveBeenCalledTimes(1));
    const firstUtterance = speech.speakMock.mock.calls[0]![0] as {
      onstart: (() => void) | null;
      onboundary: unknown;
      onend: unknown;
      onerror: unknown;
    };
    expect(firstUtterance.onstart).toBeTypeOf("function");

    const micButton = screen.getByTestId("live-mic-button");
    speech.cancelMock.mockClear();
    await user.click(micButton);
    expect(micButton).toHaveAttribute("aria-pressed", "true");
    expect(speech.cancelMock).toHaveBeenCalled();
    expect(firstUtterance.onstart).toBeNull();
    expect(firstUtterance.onboundary).toBeNull();
    expect(firstUtterance.onend).toBeNull();
    expect(firstUtterance.onerror).toBeNull();
    await user.click(micButton);
    expect(micButton).toHaveAttribute("aria-pressed", "false");

    // Hold the next reply while dictation starts; it must stay silent.
    await user.click(screen.getByTestId("quick-prompt-3"));
    await waitFor(() => expect(heldMessageStarted).toBe(true));
    await user.click(micButton);
    expect(micButton).toHaveAttribute("aria-pressed", "true");
    const turn = demoAuthoritativeTurn("slot-lost");
    heldMessage.resolve(
      jsonResponse(200, {
        ...turn,
        session_id: "s-voice",
        turn: 2,
        reply: "Browser reply during dictation.",
        assistant_reply: "Browser reply during dictation.",
      }),
    );
    await screen.findByText("Browser reply during dictation.");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(speech.speakMock).toHaveBeenCalledTimes(1);

    // Ending dictation must not replay the suppressed reply.
    await user.click(micButton);
    expect(micButton).toHaveAttribute("aria-pressed", "false");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(speech.speakMock).toHaveBeenCalledTimes(1);

    // A new reply after dictation ends is spoken normally.
    await user.click(screen.getByTestId("quick-prompt-4"));
    await waitFor(() => expect(speech.speakMock).toHaveBeenCalledTimes(2));

    unmount();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("discards blocked audio when a new HTTP 200 turn reports an error", async () => {
    removeSpeechSynthesis();
    const blocked = new Error("Autoplay blocked");
    blocked.name = "NotAllowedError";
    const audio = installAudioPlaybackMock({ blockFirstPlayPerInstance: blocked });
    const harness = createConnectedVoiceHarness({
      onMessage: ({ index }) => index === 1 ? jsonResponse(200, {
        ...demoAuthoritativeTurn("slot-lost"),
        turn: 2,
        reply: "Second reply failed.",
        assistant_reply: "Second reply failed.",
        error_kind: "http_5xx",
        error_message: "Upstream failed.",
      }) : undefined,
    });
    const user = userEvent.setup();
    renderLiveAgent();
    await waitForConnectedEngine();
    await selectLiveVoice(user, "Groq · Hannah");
    await user.click(screen.getByTestId("live-read-aloud-toggle"));
    await user.click(screen.getByTestId("quick-prompt-2"));
    await screen.findByRole("button", { name: "Play reply" });
    await user.click(screen.getByTestId("quick-prompt-2"));
    await screen.findByText("Second reply failed.");
    expect(screen.queryByTestId("live-voice-play-button")).toBeNull();
    expect(audio.revokeObjectURL).toHaveBeenCalledWith("blob:mock-voice-1");
    expect(harness.voiceCalls()).toHaveLength(1);
  });

  it("keeps a fetched WAV when audio.play rejects NotAllowedError and plays it from an accessible Play reply button without refetching", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    removeSpeechSynthesis();
    const blocked = new Error("Autoplay blocked");
    blocked.name = "NotAllowedError";
    const audio = installAudioPlaybackMock({ blockFirstPlayPerInstance: blocked });
    const harness = createConnectedVoiceHarness({});
    const user = userEvent.setup();
    const { unmount } = renderLiveAgent();
    await waitForConnectedEngine();

    await selectLiveVoice(user, "Groq · Hannah");
    await user.click(screen.getByTestId("live-read-aloud-toggle"));
    await user.click(screen.getByTestId("quick-prompt-2"));
    await waitFor(() => expect(harness.voiceCalls()).toHaveLength(1));
    await waitFor(() => expect(audio.instances).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("live-voice-play-button")).toBeInTheDocument());
    await new Promise((resolve) => setTimeout(resolve, 25));

    const player = audio.instances[0]!;
    expect(player.play).toHaveBeenCalledTimes(1);
    expect(audio.createObjectURL).toHaveBeenCalledTimes(1);
    expect(audio.revokeObjectURL).not.toHaveBeenCalled();
    expect(player.pause).not.toHaveBeenCalled();
    expect(player.src).toBe("blob:mock-voice-1");
    const status = screen.getByTestId("live-voice-status");
    expect(status).toHaveAttribute("role", "alert");
    expect(status).toHaveTextContent("blocked automatic audio playback");
    expect(status).toHaveTextContent("No new Groq request was sent");
    const messageCallsBefore = harness.calls.filter((call) =>
      call.url.endsWith("/message"),
    ).length;
    expect(messageCallsBefore).toBe(1);

    const playButton = screen.getByRole("button", { name: "Play reply" });
    expect(playButton).toBeEnabled();
    await user.click(playButton);
    expect(player.play).toHaveBeenCalledTimes(2);
    expect(harness.voiceCalls()).toHaveLength(1);
    expect(harness.calls.filter((call) => call.url.endsWith("/message"))).toHaveLength(1);
    expect(audio.createObjectURL).toHaveBeenCalledTimes(1);
    expect(audio.revokeObjectURL).not.toHaveBeenCalled();
    expect(player.src).toBe("blob:mock-voice-1");

    act(() => player.onplaying?.());
    await waitFor(() => expect(screen.queryByTestId("live-voice-play-button")).toBeNull());
    expect(screen.queryByTestId("live-voice-status")).toBeNull();

    act(() => player.onended?.());
    expect(audio.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(audio.revokeObjectURL).toHaveBeenCalledWith("blob:mock-voice-1");

    unmount();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("clears and revokes blocked WAV audio on new reply, mic, reset, disable, voice change, session change, and unmount", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    removeSpeechSynthesis();
    const blocked = new Error("Autoplay blocked");
    blocked.name = "NotAllowedError";
    const audio = installAudioPlaybackMock({ blockFirstPlayPerInstance: blocked });
    installSpeechRecognitionMock();
    createConnectedVoiceHarness({});
    const user = userEvent.setup();
    const { unmount } = renderLiveAgent();
    await waitForConnectedEngine();

    const sendPromptAndWaitBlocked = async (instanceIndex: number, promptTestId: string) => {
      await waitFor(() => expect(screen.getByTestId(promptTestId)).toBeEnabled());
      await user.click(screen.getByTestId(promptTestId));
      await waitFor(() => expect(audio.instances.length).toBeGreaterThan(instanceIndex));
      await waitFor(() =>
        expect(screen.getByTestId("live-voice-play-button")).toBeInTheDocument(),
      );
      const instance = audio.instances[instanceIndex]!;
      expect(instance.src).toBe(`blob:mock-voice-${instanceIndex + 1}`);
      expect(instance.play).toHaveBeenCalledTimes(1);
      return instance;
    };
    const expectRevoked = (instance: MockAudioInstance, url: string) => {
      expect(instance.pause).toHaveBeenCalled();
      expect(instance.src).toBe("");
      expect(instance.onplaying).toBeNull();
      expect(instance.onended).toBeNull();
      expect(instance.onerror).toBeNull();
      expect(audio.revokeObjectURL).toHaveBeenCalledWith(url);
      expect(screen.queryByTestId("live-voice-play-button")).toBeNull();
      expect(screen.queryByTestId("live-voice-status")).toBeNull();
    };

    await selectLiveVoice(user, "Groq · Hannah");
    const toggle = screen.getByTestId("live-read-aloud-toggle");
    await user.click(toggle);

    // Disable read aloud.
    const p0 = await sendPromptAndWaitBlocked(0, "quick-prompt-2");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expectRevoked(p0, "blob:mock-voice-1");

    // Voice change.
    await user.click(toggle);
    const p1 = await sendPromptAndWaitBlocked(1, "quick-prompt-3");
    await selectLiveVoice(user, "Groq · Daniel");
    expectRevoked(p1, "blob:mock-voice-2");

    // Microphone start.
    const p2 = await sendPromptAndWaitBlocked(2, "quick-prompt-4");
    const micButton = screen.getByTestId("live-mic-button");
    await user.click(micButton);
    expectRevoked(p2, "blob:mock-voice-3");
    await user.click(micButton);

    // Session/scenario change.
    const p3 = await sendPromptAndWaitBlocked(3, "quick-prompt-2");
    await user.click(screen.getByTestId("scenario-select"));
    await user.click(await screen.findByRole("option", { name: "Free Sandbox" }));
    expectRevoked(p3, "blob:mock-voice-4");

    // Reset session.
    const p4 = await sendPromptAndWaitBlocked(4, "quick-prompt-3");
    await user.click(screen.getByTestId("reset-session-button"));
    expectRevoked(p4, "blob:mock-voice-5");

    // New reply replaces and revokes the previous blocked WAV.
    const p5 = await sendPromptAndWaitBlocked(5, "quick-prompt-4");
    await user.click(screen.getByTestId("quick-prompt-2"));
    await waitFor(() => expect(p5.pause).toHaveBeenCalled());
    expect(p5.src).toBe("");
    expect(p5.onplaying).toBeNull();
    expect(audio.revokeObjectURL).toHaveBeenCalledWith("blob:mock-voice-5");
    await waitFor(() => expect(audio.instances.length).toBeGreaterThan(6));
    await waitFor(() =>
      expect(screen.getByTestId("live-voice-play-button")).toBeInTheDocument(),
    );
    const p6 = audio.instances[6]!;
    expect(p6.src).toBe("blob:mock-voice-7");

    // Unmount.
    unmount();
    expect(p6.pause).toHaveBeenCalled();
    expect(p6.src).toBe("");
    expect(p6.onplaying).toBeNull();
    expect(audio.revokeObjectURL).toHaveBeenCalledWith("blob:mock-voice-7");
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });
});
