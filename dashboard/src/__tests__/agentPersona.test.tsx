import { StrictMode, useEffect, useRef } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "@/App";
import { AgentPersona } from "@/components/AgentPersona";
import { CaseInspector } from "@/components/CaseInspector";
import { buildComparison, type PairedTrial } from "@/lib/comparison";
import { emptyNotesDocument } from "@/lib/notes";
import { getCachedWebGLSupport } from "@/lib/persona";
import { loadSampleRun } from "@/test/fixtures";
import { installDiskFetchMock } from "@/test/mockFetch";
import AppTheme from "@/theme/AppTheme";

const visiMockState = vi.hoisted(() => ({
  throwOnRender: false,
  stubCanvas: false,
  accentCalls: [] as string[],
}));

vi.mock("visi-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("visi-react")>();
  return {
    ...actual,
    createVisi: (options: Parameters<typeof actual.createVisi>[0]) => {
      const store = actual.createVisi(options);
      return new Proxy(store, {
        get(target, prop) {
          if (prop === "accent") {
            return (kind?: Parameters<typeof store.accent>[0], settings?: Parameters<typeof store.accent>[1]) => {
              if (kind) visiMockState.accentCalls.push(kind);
              return target.accent(kind, settings);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
    Visi: (props: Parameters<typeof actual.Visi>[0]) => {
      if (visiMockState.throwOnRender) {
        throw new Error("mock Visi WebGL render failure");
      }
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
    // Mirror visi-react's mount(): acquire a WebGL context on the real canvas.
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

afterEach(() => {
  visiMockState.throwOnRender = false;
  visiMockState.stubCanvas = false;
  visiMockState.accentCalls.length = 0;
});

function mockDesktopViewport(): void {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string): MediaQueryList =>
      ({
        matches: query.includes("min-width: 900px"),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList,
  });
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

describe("AgentPersona static fallback", () => {
  it("renders an accessible dark-stage SVG fallback in jsdom with persona metadata and zero console.error", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { container } = render(
      <AgentPersona
        figure="lantern"
        feeling="warm"
        activity="speaking"
        accent="soft-nod"
        framing="bust"
      />,
    );

    const persona = screen.getByTestId("agent-persona");
    expect(persona).toHaveAttribute("data-persona-figure", "lantern");
    expect(persona).toHaveAttribute("data-persona-feeling", "warm");
    expect(persona).toHaveAttribute("data-persona-activity", "speaking");
    expect(persona).toHaveAttribute("data-persona-renderer", "fallback");
    expect(persona).toHaveAttribute("data-persona-stage", "light");
    expect(persona).toHaveAttribute("data-persona-tint", "default");
    expect(container.querySelector("canvas")).toBeNull();
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute("role", "img");
    expect(screen.getByRole("img", { name: /Lantern persona/ })).toBeInTheDocument();
    expect(svg?.querySelector("title")?.textContent).toContain("Lantern persona");
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("reflects figure, feeling, and tint metadata across all seven figures", () => {
    const figures = [
      "visitor",
      "lantern",
      "sentinel",
      "warden",
      "keeper",
      "sprout",
      "flame",
    ] as const;
    for (const figure of figures) {
      const { unmount } = render(
        <AgentPersona
          figure={figure}
          feeling="unsure"
          activity="thinking"
          framing="face"
          tint="#22d3ee"
        />,
      );
      const persona = screen.getByTestId("agent-persona");
      expect(persona).toHaveAttribute("data-persona-figure", figure);
      expect(persona).toHaveAttribute("data-persona-feeling", "unsure");
      expect(persona).toHaveAttribute("data-persona-activity", "thinking");
      expect(persona).toHaveAttribute("data-persona-renderer", "fallback");
      expect(persona).toHaveAttribute("data-persona-stage", "light");
      expect(persona).toHaveAttribute("data-persona-tint", "#22D3EE");
      unmount();
    }
  });

  it("catches a mocked <Visi> render error in the local ErrorBoundary and falls back cleanly", () => {
    mockWebGLAvailable();
    visiMockState.throwOnRender = true;
    // React logs caught render errors in development via console.error; silence it
    // so this test verifies the boundary fallback without stderr noise.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    render(
      <AgentPersona
        figure="sentinel"
        feeling="startled"
        activity="idle"
        framing="face"
      />,
    );

    const persona = screen.getByTestId("agent-persona");
    expect(persona).toHaveAttribute("data-persona-renderer", "fallback");
    expect(persona).toHaveAttribute("data-persona-stage", "light");
    expect(persona).toHaveAttribute("data-persona-figure", "sentinel");
    expect(persona).toHaveAttribute("data-persona-feeling", "startled");
    expect(persona).toHaveAttribute("data-persona-activity", "idle");
    expect(screen.getByRole("img", { name: /Sentinel persona/ })).toBeInTheDocument();
    expect(consoleError).toHaveBeenCalled();
  });

  it("follows the stage mode for both WebGL and fallback renderers", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { unmount } = render(
      <AgentPersona figure="visitor" feeling="startled" activity="idle" framing="bust" />,
    );
    const fallbackPersona = screen.getByTestId("agent-persona");
    expect(fallbackPersona).toHaveAttribute("data-persona-renderer", "fallback");
    expect(fallbackPersona).toHaveAttribute("data-persona-stage", "light");
    unmount();

    mockWebGLAvailable();
    visiMockState.stubCanvas = true;
    render(
      <AgentPersona
        figure="visitor"
        feeling="startled"
        activity="idle"
        framing="bust"
        stageMode="dark"
        followPointer={false}
      />,
    );
    const webglPersona = screen.getByTestId("agent-persona");
    expect(webglPersona).toHaveAttribute("data-persona-renderer", "webgl");
    expect(webglPersona).toHaveAttribute("data-persona-stage", "dark");
    expect(screen.getByTestId("mock-visi-canvas")).toBeInTheDocument();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("recreates the controller on tint changes and calls WEBGL_lose_context.loseContext() on remount and unmount", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const webgl = mockWebGLAvailable();
    visiMockState.stubCanvas = true;

    const { rerender, unmount } = render(
      <AgentPersona
        figure="visitor"
        feeling="warm"
        activity="idle"
        framing="bust"
        tint="#3b82f6"
      />,
    );

    const firstCanvas = screen.getByTestId("mock-visi-canvas") as HTMLCanvasElement;
    const firstRecord = webgl.entries.get(firstCanvas);
    expect(firstRecord).toBeDefined();
    expect(screen.getByTestId("agent-persona")).toHaveAttribute("data-persona-tint", "#3B82F6");
    firstRecord!.loseContext.mockClear();

    rerender(
      <AgentPersona
        figure="visitor"
        feeling="warm"
        activity="idle"
        framing="bust"
        tint="#22d3ee"
      />,
    );

    expect(firstRecord!.loseContext).toHaveBeenCalledTimes(1);
    const secondCanvas = screen.getByTestId("mock-visi-canvas") as HTMLCanvasElement;
    expect(secondCanvas).not.toBe(firstCanvas);
    expect(screen.getByTestId("agent-persona")).toHaveAttribute("data-persona-tint", "#22D3EE");
    const secondRecord = webgl.entries.get(secondCanvas);
    expect(secondRecord).toBeDefined();
    secondRecord!.loseContext.mockClear();

    unmount();
    expect(secondRecord!.loseContext).toHaveBeenCalledTimes(1);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("fires fresh Talk accents from the pool when talkNonce increments while speaking", () => {
    mockWebGLAvailable();
    visiMockState.stubCanvas = true;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { rerender } = render(
      <AgentPersona
        figure="visitor"
        feeling="warm"
        activity="speaking"
        framing="bust"
        talkNonce={0}
      />,
    );
    expect(visiMockState.accentCalls).toEqual([]);
    rerender(
      <AgentPersona
        figure="visitor"
        feeling="warm"
        activity="speaking"
        framing="bust"
        talkNonce={1}
      />,
    );
    expect(visiMockState.accentCalls).toEqual(["up-nod"]);
    rerender(
      <AgentPersona
        figure="visitor"
        feeling="warm"
        activity="speaking"
        framing="bust"
        talkNonce={2}
      />,
    );
    expect(visiMockState.accentCalls).toEqual(["up-nod", "soft-nod"]);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });
});

describe("CaseInspector asymmetric persona isolation", () => {
  it("does not leak baseline claim-audit contradictions into a candidate missing its audit", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const run = loadSampleRun("m3-seeded-regression");
    const basePair = buildComparison(run).pairs.find((entry) => entry.key === "slot-lost::0::1");
    if (!basePair || !basePair.candidate || !basePair.candidate.evaluation) {
      throw new Error("expected slot-lost::0::1 candidate evaluation");
    }

    const asymmetricPair: PairedTrial = {
      ...basePair,
      candidate: {
        ...basePair.candidate,
        audit: null,
        evaluation: {
          ...basePair.candidate.evaluation,
          verdict: "Fail",
          findings: basePair.candidate.evaluation.findings.map((finding) => ({
            ...finding,
            rule_id: "slot_conflict_handled",
          })),
        },
      },
      candidateRuleIds: ["slot_conflict_handled"],
      candidateClaimAudit: null,
      baselineClaimAudit: {
        match: 0,
        contradiction: 1,
        review: 0,
        total: 1,
        topVerdict: "Contradiction",
      },
    };

    render(
      <AppTheme>
        <CaseInspector
          pair={asymmetricPair}
          notes={emptyNotesDocument(run.fingerprint)}
          onNotesChange={() => {}}
          storageWarning={null}
          variant="page"
          isDesktop={false}
          onClose={() => {}}
          personaPreference={{ enabled: true, figure: "visitor", tint: null }}
        />
      </AppTheme>,
    );

    const persona = screen.getByTestId("inspector-persona");
    expect(persona).toHaveAttribute("data-persona-feeling", "deflated");
    expect(persona).toHaveAttribute("data-persona-activity", "working");
    expect(persona).toHaveAttribute("data-persona-stage", "light");
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("keeps a complete baseline Pass warm/speaking when only candidate artifacts are incomplete", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = userEvent.setup();
    const run = loadSampleRun("m3-seeded-regression");
    const basePair = buildComparison(run).pairs.find((entry) => entry.key === "slot-lost::0::1");
    if (!basePair || !basePair.baseline || !basePair.candidate) {
      throw new Error("expected slot-lost::0::1 baseline and candidate");
    }

    const asymmetricPair: PairedTrial = {
      ...basePair,
      baseline: {
        ...basePair.baseline,
        issues: [],
      },
      candidate: {
        ...basePair.candidate,
        evaluation: basePair.candidate.evaluation
          ? { ...basePair.candidate.evaluation, verdict: "Review" }
          : null,
        issues: [
          {
            level: "incomplete",
            file: "traces/candidate.json",
            path: "evidence_completeness.calendar",
            message: "Calendar evidence missing",
          },
        ],
      },
      candidateVerdict: "Review",
      incomplete: true,
      incompleteReasons: ["Candidate calendar evidence missing"],
    };

    render(
      <AppTheme>
        <CaseInspector
          pair={asymmetricPair}
          notes={emptyNotesDocument(run.fingerprint)}
          onNotesChange={() => {}}
          storageWarning={null}
          variant="page"
          isDesktop={false}
          onClose={() => {}}
          personaPreference={{ enabled: true, figure: "visitor", tint: null }}
        />
      </AppTheme>,
    );

    // Candidate view stays unsure/thinking.
    expect(screen.getByTestId("inspector-persona")).toHaveAttribute(
      "data-persona-feeling",
      "unsure",
    );
    expect(screen.getByTestId("inspector-persona")).toHaveAttribute(
      "data-persona-activity",
      "thinking",
    );

    // Baseline view stays warm/speaking because baseline itself is a complete Pass.
    await user.click(screen.getByRole("button", { name: "Baseline" }));
    expect(screen.getByTestId("inspector-persona")).toHaveAttribute(
      "data-persona-feeling",
      "warm",
    );
    expect(screen.getByTestId("inspector-persona")).toHaveAttribute(
      "data-persona-activity",
      "speaking",
    );
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });
});

describe("dashboard persona wiring across placements", () => {
  it("switches figures through the quick picker and hides/shows persona across Gate Hero and Drawer Inspector with persistence", async () => {
    mockDesktopViewport();
    installDiskFetchMock({ firstSampleId: "m3-seeded-regression" });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = userEvent.setup();
    const { unmount } = render(<App />);

    expect(await screen.findByTestId("release-gate-badge")).toHaveTextContent("BLOCK");
    const gatePersona = screen.getByTestId("gate-persona");
    expect(gatePersona).toHaveAttribute("data-persona-figure", "visitor");
    expect(gatePersona).toHaveAttribute("data-persona-renderer", "fallback");
    expect(gatePersona).toHaveAttribute("data-persona-feeling", "startled");
    expect(gatePersona).toHaveAttribute("data-persona-activity", "idle");
    expect(gatePersona).toHaveAttribute("data-persona-stage", "light");
    expect(gatePersona).toHaveAttribute("data-persona-tint", "default");
    expect(screen.getByTestId("gate-persona-hero")).toBeInTheDocument();
    expect(screen.getByTestId("gate-persona-picker").querySelectorAll("button")).toHaveLength(7);
    expect(screen.getByTestId("persona-caption")).toHaveTextContent(
      "Reflects saved verdicts only",
    );
    expect(screen.getByTestId("side-persona-summary")).toHaveTextContent("Visitor · Visible");

    // Switch figure through the zero-WebGL quick picker.
    await user.click(screen.getByRole("button", { name: "Select Lantern figure" }));
    await waitFor(() => {
      expect(screen.getByTestId("gate-persona")).toHaveAttribute(
        "data-persona-figure",
        "lantern",
      );
    });
    expect(JSON.parse(window.localStorage.getItem("callbench:persona:v1")!)).toEqual({
      enabled: true,
      figure: "lantern",
      tint: null,
    });

    // Talk pulses speaking and a fresh accent through the shared state.
    await user.click(screen.getByTestId("gate-persona-talk"));
    expect(screen.getByTestId("gate-persona")).toHaveAttribute("data-persona-activity", "speaking");
    expect(screen.getByTestId("gate-persona-talk")).toHaveAttribute("aria-pressed", "true");

    // Hide persona; it is omitted while the Show button stays visible.
    await user.click(screen.getByTestId("persona-toggle"));
    expect(screen.queryByTestId("gate-persona")).toBeNull();
    expect(screen.getByTestId("persona-toggle")).toHaveTextContent("Show persona");
    expect(screen.getByTestId("persona-toggle")).toHaveAttribute("aria-pressed", "false");
    expect(JSON.parse(window.localStorage.getItem("callbench:persona:v1")!)).toEqual({
      enabled: false,
      figure: "lantern",
      tint: null,
    });

    // Hidden state carries into the Drawer inspector placement.
    const row = document.querySelector<HTMLElement>('[data-trial-key="slot-lost::0::1"]')!;
    await user.click(row);
    await screen.findByTestId("inspector-sheet");
    expect(screen.getByTestId("case-inspector")).toBeInTheDocument();
    expect(screen.queryByTestId("inspector-persona")).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByTestId("inspector-sheet")).toBeNull();
    });

    // Show persona restores the persisted figure.
    await user.click(screen.getByTestId("persona-toggle"));
    expect(screen.getByTestId("gate-persona")).toHaveAttribute(
      "data-persona-figure",
      "lantern",
    );
    expect(screen.getByTestId("persona-toggle")).toHaveTextContent("Hide persona");
    expect(screen.getByTestId("persona-toggle")).toHaveAttribute("aria-pressed", "true");

    // Drawer inspector placement uses the shared figure, face framing and dark stage.
    await user.click(row);
    await screen.findByTestId("inspector-sheet");
    const inspectorPersona = screen.getByTestId("inspector-persona");
    expect(inspectorPersona).toHaveAttribute("data-persona-figure", "lantern");
    expect(inspectorPersona).toHaveAttribute("data-persona-renderer", "fallback");
    expect(inspectorPersona).toHaveAttribute("data-persona-tint", "default");
    expect(inspectorPersona).toHaveAttribute("data-persona-stage", "light");
    expect(inspectorPersona).toHaveAttribute("data-persona-feeling", "startled");
    expect(inspectorPersona).toHaveAttribute("data-persona-activity", "speaking");
    expect(screen.getByTestId("gate-persona")).toHaveAttribute(
      "data-persona-figure",
      "lantern",
    );
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByTestId("inspector-sheet")).toBeNull();
    });

    // Remount reads persisted preference from localStorage.
    unmount();
    render(<App />);
    expect(await screen.findByTestId("release-gate-badge")).toHaveTextContent("BLOCK");
    await waitFor(() => {
      expect(screen.getByTestId("gate-persona")).toHaveAttribute(
        "data-persona-figure",
        "lantern",
      );
    });
    expect(screen.getByTestId("persona-toggle")).toHaveAttribute("aria-pressed", "true");

    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("defers WebGL hydration behind rAF + mountDelayMs while painting the fallback frame first", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockWebGLAvailable();
    visiMockState.stubCanvas = true;

    render(
      <AgentPersona
        testId="deferred-persona"
        figure="visitor"
        feeling="calm"
        activity="idle"
        framing="bust"
        deferWebGL
        mountDelayMs={10}
      />,
    );

    const initial = screen.getByTestId("deferred-persona");
    expect(initial).toHaveAttribute("data-persona-renderer", "fallback");
    expect(initial).toHaveAttribute("data-persona-hydrated", "false");
    expect(initial).toHaveAttribute("data-persona-stage", "light");
    expect(initial.querySelector("canvas")).toBeNull();
    expect(initial.querySelector('svg[role="img"]')).not.toBeNull();

    await waitFor(() => {
      expect(screen.getByTestId("deferred-persona")).toHaveAttribute(
        "data-persona-hydrated",
        "true",
      );
    });
    const hydrated = screen.getByTestId("deferred-persona");
    expect(hydrated).toHaveAttribute("data-persona-renderer", "webgl");
    expect(hydrated.querySelector("canvas")).not.toBeNull();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("defers tint remounts to fallback without synchronous double-mounting and releases the old canvas once", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { entries } = mockWebGLAvailable();
    visiMockState.stubCanvas = true;

    const { rerender } = render(
      <AppTheme>
        <AgentPersona
          testId="deferred-tint-persona"
          figure="lantern"
          feeling="calm"
          activity="idle"
          framing="bust"
          tint="#3b82f6"
          deferWebGL
          mountDelayMs={0}
        />
      </AppTheme>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("deferred-tint-persona")).toHaveAttribute(
        "data-persona-hydrated",
        "true",
      );
    });
    const firstCanvas = screen
      .getByTestId("deferred-tint-persona")
      .querySelector("canvas") as HTMLCanvasElement;
    const firstRecord = entries.get(firstCanvas);
    expect(firstRecord).toBeDefined();
    firstRecord!.loseContext.mockClear();

    rerender(
      <AppTheme>
        <AgentPersona
          testId="deferred-tint-persona"
          figure="lantern"
          feeling="calm"
          activity="idle"
          framing="bust"
          tint="#22d3ee"
          deferWebGL
          mountDelayMs={0}
        />
      </AppTheme>,
    );

    const transitioning = screen.getByTestId("deferred-tint-persona");
    expect(transitioning).toHaveAttribute("data-persona-renderer", "fallback");
    expect(transitioning).toHaveAttribute("data-persona-hydrated", "false");
    expect(transitioning).toHaveAttribute("data-persona-tint", "#22D3EE");
    expect(transitioning.querySelector("canvas")).toBeNull();
    expect(firstRecord!.loseContext).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(screen.getByTestId("deferred-tint-persona")).toHaveAttribute(
        "data-persona-hydrated",
        "true",
      );
    });
    const second = screen.getByTestId("deferred-tint-persona");
    expect(second).toHaveAttribute("data-persona-renderer", "webgl");
    expect(second).toHaveAttribute("data-persona-tint", "#22D3EE");
    expect(second.querySelector("canvas")).not.toBeNull();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("re-defers WebGL hydration on rapid A -> B -> A tint switches before B finishes mounting", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { entries } = mockWebGLAvailable();
    visiMockState.stubCanvas = true;

    const { rerender } = render(
      <AppTheme>
        <AgentPersona
          testId="rapid-tint-persona"
          figure="lantern"
          feeling="calm"
          activity="idle"
          framing="bust"
          tint="#3b82f6"
          deferWebGL
          mountDelayMs={20}
        />
      </AppTheme>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("rapid-tint-persona")).toHaveAttribute(
        "data-persona-hydrated",
        "true",
      );
    });
    const firstCanvas = screen
      .getByTestId("rapid-tint-persona")
      .querySelector("canvas") as HTMLCanvasElement;
    const firstRecord = entries.get(firstCanvas);
    expect(firstRecord).toBeDefined();
    firstRecord!.loseContext.mockClear();

    rerender(
      <AppTheme>
        <AgentPersona
          testId="rapid-tint-persona"
          figure="lantern"
          feeling="calm"
          activity="idle"
          framing="bust"
          tint="#22d3ee"
          deferWebGL
          mountDelayMs={20}
        />
      </AppTheme>,
    );
    const mid = screen.getByTestId("rapid-tint-persona");
    expect(mid).toHaveAttribute("data-persona-hydrated", "false");
    expect(mid.querySelector("canvas")).toBeNull();
    expect(firstRecord!.loseContext).toHaveBeenCalledTimes(1);

    rerender(
      <AppTheme>
        <AgentPersona
          testId="rapid-tint-persona"
          figure="lantern"
          feeling="calm"
          activity="idle"
          framing="bust"
          tint="#3b82f6"
          deferWebGL
          mountDelayMs={20}
        />
      </AppTheme>,
    );
    const returned = screen.getByTestId("rapid-tint-persona");
    expect(returned).toHaveAttribute("data-persona-renderer", "fallback");
    expect(returned).toHaveAttribute("data-persona-hydrated", "false");
    expect(returned).toHaveAttribute("data-persona-tint", "#3B82F6");
    expect(returned.querySelector("canvas")).toBeNull();

    await waitFor(() => {
      expect(screen.getByTestId("rapid-tint-persona")).toHaveAttribute(
        "data-persona-hydrated",
        "true",
      );
    });
    const finalEl = screen.getByTestId("rapid-tint-persona");
    expect(finalEl).toHaveAttribute("data-persona-renderer", "webgl");
    expect(finalEl).toHaveAttribute("data-persona-tint", "#3B82F6");
    expect(finalEl.querySelector("canvas")).not.toBeNull();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("keeps the live WebGL context under React StrictMode and loses it only on unmount", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { entries } = mockWebGLAvailable();
    visiMockState.stubCanvas = true;

    const { unmount } = render(
      <StrictMode>
        <AppTheme>
          <AgentPersona
            testId="strictmode-persona"
            figure="visitor"
            feeling="calm"
            activity="idle"
            framing="bust"
          />
        </AppTheme>
      </StrictMode>,
    );

    const canvas = screen
      .getByTestId("strictmode-persona")
      .querySelector("canvas") as HTMLCanvasElement | null;
    expect(canvas).not.toBeNull();
    const record = canvas ? entries.get(canvas) : undefined;
    expect(record).toBeDefined();
    expect(record!.loseContext).not.toHaveBeenCalled();

    unmount();
    expect(record!.loseContext).toHaveBeenCalledTimes(1);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });
});

describe("getCachedWebGLSupport", () => {
  it("caches the probe for the same getContext reference and invalidates when getContext or WebGL constructors change", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("WebGLRenderingContext", function WebGLRenderingContext() {});
    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    try {
      const failingProbe = vi.fn(function (this: HTMLCanvasElement, contextId: string) {
        void this;
        if (contextId !== "webgl" && contextId !== "webgl2") return null;
        return null;
      }) as unknown as HTMLCanvasElement["getContext"];
      HTMLCanvasElement.prototype.getContext = failingProbe;

      expect(getCachedWebGLSupport()).toBe(false);
      expect(failingProbe).toHaveBeenCalledTimes(2);
      expect(getCachedWebGLSupport()).toBe(false);
      expect(failingProbe).toHaveBeenCalledTimes(2);

      // Swap the prototype method: the cache key changes, so a fresh probe runs.
      const loseContext = vi.fn();
      const workingProbe = vi.fn(function (this: HTMLCanvasElement, contextId: string) {
        void this;
        if (contextId !== "webgl" && contextId !== "webgl2") return null;
        return {
          getExtension: (name: string) =>
            name === "WEBGL_lose_context" ? { loseContext } : null,
        };
      }) as unknown as HTMLCanvasElement["getContext"];
      HTMLCanvasElement.prototype.getContext = workingProbe;

      expect(getCachedWebGLSupport()).toBe(true);
      expect(workingProbe).toHaveBeenCalledTimes(1);
      expect(loseContext).toHaveBeenCalledTimes(1);
      expect(getCachedWebGLSupport()).toBe(true);
      expect(workingProbe).toHaveBeenCalledTimes(1);

      // Changing the WebGL constructor globals invalidates the cache as well.
      vi.stubGlobal("WebGLRenderingContext", undefined);
      expect(getCachedWebGLSupport()).toBe(false);
      expect(workingProbe).toHaveBeenCalledTimes(1);
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      HTMLCanvasElement.prototype.getContext = originalGetContext;
    }
  });
});
