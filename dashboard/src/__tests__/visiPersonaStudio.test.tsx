import { useEffect, useRef, useState } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VisiPersonaStudio } from "@/components/VisiPersonaStudio";
import {
  PERSONA_FIGURE_OPTIONS,
  TALK_ACCENT_POOL,
  type PersonaExpression,
} from "@/lib/persona";
import AppTheme from "@/theme/AppTheme";

const studioMockState = vi.hoisted(() => ({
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
            return (
              kind?: Parameters<typeof store.accent>[0],
              settings?: Parameters<typeof store.accent>[1],
            ) => {
              if (kind) studioMockState.accentCalls.push(kind);
              return target.accent(kind, settings);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
    Visi: (props: Parameters<typeof actual.Visi>[0]) => {
      return <MockVisiCanvas label={props.label} />;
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
      width={200}
      height={200}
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

const VERDICT_EXPRESSION: PersonaExpression = {
  feeling: "unsure",
  activity: "thinking",
  accent: null,
};

function StudioHarness({
  initialFigure = "visitor",
  initialTint = null,
  expression = VERDICT_EXPRESSION,
  onFigureChange,
  onTintChange,
}: {
  initialFigure?: "visitor" | "lantern" | "sentinel" | "warden" | "keeper" | "sprout" | "flame";
  initialTint?: string | null;
  expression?: PersonaExpression;
  onFigureChange?: (figure: "visitor" | "lantern" | "sentinel" | "warden" | "keeper" | "sprout" | "flame") => void;
  onTintChange?: (tint: string | null) => void;
}) {
  const [figure, setFigure] = useState(initialFigure);
  const [tint, setTint] = useState<string | null>(initialTint);
  return (
    <AppTheme>
      <VisiPersonaStudio
        figure={figure}
        tint={tint}
        expression={expression}
        onFigureChange={(next) => {
          setFigure(next);
          onFigureChange?.(next);
        }}
        onTintChange={(next) => {
          setTint(next);
          onTintChange?.(next);
        }}
      />
    </AppTheme>
  );
}

beforeEach(() => {
  studioMockState.accentCalls.length = 0;
});

afterEach(() => {
  studioMockState.accentCalls.length = 0;
});

describe("VisiPersonaStudio", () => {
  it("renders Verdict Sync by default with zero-WebGL thumbnails, 12 swatches + reset, 11 feelings, and 5 activities", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = userEvent.setup();
    const onFigureChange = vi.fn();
    const onTintChange = vi.fn();
    render(
      <StudioHarness onFigureChange={onFigureChange} onTintChange={onTintChange} />,
    );

    expect(screen.getByRole("heading", { name: "VISI LAB" })).toBeInTheDocument();
    expect(screen.getByTestId("studio-mode-sync")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("studio-mode-preview")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("studio-preview-status")).toBeNull();
    expect(screen.getByTestId("studio-persona")).toHaveAttribute(
      "data-persona-feeling",
      "unsure",
    );
    expect(screen.getByTestId("studio-persona")).toHaveAttribute(
      "data-persona-activity",
      "thinking",
    );
    expect(screen.getByTestId("studio-persona")).toHaveAttribute("data-persona-tint", "default");

    const figureGrid = screen.getByTestId("studio-figure-picker");
    expect(figureGrid.querySelectorAll("button")).toHaveLength(7);
    expect(figureGrid.querySelectorAll("canvas")).toHaveLength(0);
    expect(within(figureGrid).getAllByRole("button")).toHaveLength(7);

    const feelingButtons = screen
      .getByTestId("studio-control-rail")
      .querySelectorAll<HTMLElement>('[data-testid^="studio-feeling-"]');
    expect(feelingButtons).toHaveLength(11);
    const activityButtons = screen
      .getByTestId("studio-control-rail")
      .querySelectorAll<HTMLElement>('[data-testid^="studio-activity-"]');
    expect(activityButtons).toHaveLength(5);
    const swatchButtons = screen
      .getByTestId("studio-tint-swatches")
      .querySelectorAll<HTMLElement>('[data-testid^="studio-tint-"]');
    expect(swatchButtons).toHaveLength(13);
    expect(screen.getByTestId("studio-tint-default")).toHaveTextContent("Default");

    // Figure and tint changes update the shared preference without leaving Verdict Sync.
    await user.click(screen.getByTestId("studio-figure-lantern"));
    expect(onFigureChange).toHaveBeenCalledWith("lantern");
    expect(screen.getByTestId("studio-persona")).toHaveAttribute("data-persona-figure", "lantern");
    expect(screen.queryByTestId("studio-preview-status")).toBeNull();

    await user.click(screen.getByTestId("studio-tint-cyan"));
    expect(onTintChange).toHaveBeenCalledWith("#22D3EE");
    expect(screen.getByTestId("studio-persona")).toHaveAttribute("data-persona-tint", "#22D3EE");
    expect(screen.queryByTestId("studio-preview-status")).toBeNull();

    await user.click(screen.getByTestId("studio-tint-default"));
    expect(onTintChange).toHaveBeenCalledWith(null);
    expect(screen.getByTestId("studio-persona")).toHaveAttribute("data-persona-tint", "default");

    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("switches between Verdict Sync and Lab Preview, and Talk fires pooled accents", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockWebGLAvailable();
    const user = userEvent.setup();
    const expression: PersonaExpression = {
      feeling: "deflated",
      activity: "idle",
      accent: null,
    };
    render(<StudioHarness expression={expression} />);

    expect(screen.getByTestId("studio-persona")).toHaveAttribute(
      "data-persona-feeling",
      "deflated",
    );
    expect(screen.getByTestId("studio-persona")).toHaveAttribute(
      "data-persona-activity",
      "idle",
    );
    expect(screen.getByTestId("studio-caption")).toHaveTextContent(
      "Verdict Sync · Reflects saved verdicts only",
    );

    // Feeling click enters Lab Preview, keeping the verdict activity as the base preview state.
    await user.click(screen.getByTestId("studio-feeling-warm"));
    expect(screen.getByTestId("studio-preview-status")).toHaveTextContent(
      "Previewing expression — saved verdicts unchanged",
    );
    expect(screen.getByTestId("studio-mode-preview")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("studio-persona")).toHaveAttribute(
      "data-persona-feeling",
      "warm",
    );
    expect(screen.getByTestId("studio-persona")).toHaveAttribute(
      "data-persona-activity",
      "idle",
    );
    expect(screen.getByTestId("studio-feeling-warm")).toHaveAttribute("aria-pressed", "true");

    // Activity click updates activity in Lab Preview.
    await user.click(screen.getByTestId("studio-activity-thinking"));
    expect(screen.getByTestId("studio-persona")).toHaveAttribute(
      "data-persona-activity",
      "thinking",
    );

    // Talk stays speaking and fires fresh pooled accents.
    await user.click(screen.getByTestId("studio-talk"));
    expect(screen.getByTestId("studio-persona")).toHaveAttribute(
      "data-persona-activity",
      "speaking",
    );
    expect(studioMockState.accentCalls).toHaveLength(1);
    expect(TALK_ACCENT_POOL).toContain(studioMockState.accentCalls[0]);
    await user.click(screen.getByTestId("studio-talk"));
    expect(studioMockState.accentCalls).toHaveLength(2);
    expect(studioMockState.accentCalls[1]).not.toBe(studioMockState.accentCalls[0]);

    // Return to Verdict Sync restores the saved-verdict expression immediately.
    await user.click(screen.getByTestId("studio-return-sync"));
    expect(screen.queryByTestId("studio-preview-status")).toBeNull();
    expect(screen.getByTestId("studio-mode-sync")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("studio-persona")).toHaveAttribute(
      "data-persona-feeling",
      "deflated",
    );
    expect(screen.getByTestId("studio-persona")).toHaveAttribute(
      "data-persona-activity",
      "idle",
    );

    // The mode toggle also seeds Lab Preview from the verdict expression.
    await user.click(screen.getByTestId("studio-mode-preview"));
    expect(screen.getByTestId("studio-preview-status")).toBeInTheDocument();
    expect(screen.getByTestId("studio-persona")).toHaveAttribute(
      "data-persona-feeling",
      "deflated",
    );
    await user.click(screen.getByTestId("studio-mode-sync"));
    expect(screen.queryByTestId("studio-preview-status")).toBeNull();

    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("recreates the controller on tint changes and releases the old WebGL context", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const webgl = mockWebGLAvailable();
    const user = userEvent.setup();
    render(<StudioHarness initialTint="#3B82F6" />);

    const firstCanvas = screen
      .getByTestId("studio-persona")
      .querySelector("canvas") as HTMLCanvasElement;
    const firstRecord = webgl.entries.get(firstCanvas)!;
    expect(firstRecord).toBeDefined();
    firstRecord.loseContext.mockClear();

    await user.click(screen.getByTestId("studio-tint-amber"));
    expect(firstRecord.loseContext).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("studio-persona")).toHaveAttribute("data-persona-tint", "#EAB308");
    const secondCanvas = screen
      .getByTestId("studio-persona")
      .querySelector("canvas") as HTMLCanvasElement;
    expect(secondCanvas).not.toBe(firstCanvas);

    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("keeps a single active hero persona across all seven figure selections and omits the live gallery", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockWebGLAvailable();
    const user = userEvent.setup();
    const onFigureChange = vi.fn();
    render(<StudioHarness onFigureChange={onFigureChange} />);

    const studio = screen.getByTestId("visi-persona-studio");
    const figureGrid = screen.getByTestId("studio-figure-picker");
    expect(within(figureGrid).getAllByRole("button")).toHaveLength(7);
    expect(studio.querySelectorAll("[data-persona-root]")).toHaveLength(1);
    expect(studio.querySelectorAll("canvas")).toHaveLength(1);

    // No Launch all / Back to one toggle and no heavy live gallery exist.
    expect(screen.queryByTestId("studio-gallery-toggle")).toBeNull();
    expect(screen.queryByTestId("studio-gallery")).toBeNull();
    expect(screen.queryByText(/launch all/i)).toBeNull();
    expect(screen.queryByText(/back to one/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /launch all|back to one/i })).toBeNull();

    for (const option of PERSONA_FIGURE_OPTIONS) {
      await user.click(screen.getByTestId(`studio-figure-${option.figure}`));
      expect(onFigureChange).toHaveBeenLastCalledWith(option.figure);
      expect(screen.getByTestId("studio-persona")).toHaveAttribute(
        "data-persona-figure",
        option.figure,
      );
      expect(screen.getByTestId("studio-nameplate")).toHaveTextContent(option.label);
      expect(screen.getByTestId(`studio-figure-${option.figure}`)).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      const selectedFigures = within(figureGrid)
        .getAllByRole("button")
        .filter((button) => button.getAttribute("aria-pressed") === "true");
      expect(selectedFigures).toHaveLength(1);
      expect(selectedFigures[0]).toBe(screen.getByTestId(`studio-figure-${option.figure}`));
      expect(studio.querySelectorAll("[data-persona-root]")).toHaveLength(1);
      expect(studio.querySelectorAll("canvas")).toHaveLength(1);
      expect(screen.queryByTestId("studio-gallery")).toBeNull();
      expect(screen.queryByText(/launch all|back to one/i)).toBeNull();
    }
    expect(onFigureChange).toHaveBeenCalledTimes(PERSONA_FIGURE_OPTIONS.length);

    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("supports keyboard-only activation for figure, tint, feeling, activity, Talk, and mode controls", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockWebGLAvailable();
    const user = userEvent.setup();
    const onFigureChange = vi.fn();
    const onTintChange = vi.fn();
    render(<StudioHarness onFigureChange={onFigureChange} onTintChange={onTintChange} />);

    const figureButtons = within(screen.getByTestId("studio-figure-picker")).getAllByRole("button");
    figureButtons[4].focus();
    expect(document.activeElement).toBe(figureButtons[4]);
    await user.keyboard("{Enter}");
    expect(onFigureChange).toHaveBeenLastCalledWith("lantern");
    expect(screen.getByTestId("studio-persona")).toHaveAttribute("data-persona-figure", "lantern");

    // Tabbing advances to the next zero-WebGL thumbnail, which activates with Space.
    await user.tab();
    expect(document.activeElement).toBe(figureButtons[5]);
    await user.keyboard(" ");
    expect(onFigureChange).toHaveBeenLastCalledWith("flame");
    expect(screen.getByTestId("studio-persona")).toHaveAttribute("data-persona-figure", "flame");
    expect(screen.getByTestId("studio-figure-flame")).toHaveAttribute("aria-pressed", "true");

    const amber = screen.getByTestId("studio-tint-amber");
    amber.focus();
    await user.keyboard(" ");
    expect(onTintChange).toHaveBeenLastCalledWith("#EAB308");
    expect(screen.getByTestId("studio-persona")).toHaveAttribute("data-persona-tint", "#EAB308");

    const warm = screen.getByTestId("studio-feeling-warm");
    warm.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("studio-preview-status")).toBeInTheDocument();
    expect(screen.getByTestId("studio-persona")).toHaveAttribute("data-persona-feeling", "warm");
    expect(warm).toHaveAttribute("aria-pressed", "true");

    const think = screen.getByTestId("studio-activity-thinking");
    think.focus();
    await user.keyboard(" ");
    expect(screen.getByTestId("studio-persona")).toHaveAttribute("data-persona-activity", "thinking");

    const talk = screen.getByTestId("studio-talk");
    talk.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("studio-persona")).toHaveAttribute("data-persona-activity", "speaking");
    expect(studioMockState.accentCalls).toHaveLength(1);

    const returnSync = screen.getByTestId("studio-return-sync");
    returnSync.focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("studio-preview-status")).toBeNull();
    expect(screen.getByTestId("studio-mode-sync")).toHaveAttribute("aria-pressed", "true");

    const studio = screen.getByTestId("visi-persona-studio");
    expect(studio.querySelectorAll("[data-persona-root]")).toHaveLength(1);
    expect(studio.querySelectorAll("canvas")).toHaveLength(1);
    expect(screen.queryByTestId("studio-gallery-toggle")).toBeNull();
    expect(screen.queryByTestId("studio-gallery")).toBeNull();
    expect(screen.queryByText(/launch all|back to one/i)).toBeNull();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("keeps the single hero WebGL context alive across figure selection and releases it on unmount", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const webgl = mockWebGLAvailable();
    const user = userEvent.setup();
    const { unmount } = render(<StudioHarness />);

    const heroCanvas = screen
      .getByTestId("studio-persona")
      .querySelector("canvas") as HTMLCanvasElement;
    const heroRecord = webgl.entries.get(heroCanvas)!;
    expect(heroRecord).toBeDefined();
    heroRecord.loseContext.mockClear();

    // Figure selection updates the existing single hero without spawning extra
    // canvases or releasing the live WebGL context.
    await user.click(screen.getByTestId("studio-figure-warden"));
    expect(screen.getByTestId("studio-persona")).toHaveAttribute("data-persona-figure", "warden");
    expect(screen.getByTestId("studio-persona").querySelector("canvas")).toBe(heroCanvas);
    expect(heroRecord.loseContext).not.toHaveBeenCalled();
    expect(screen.getByTestId("visi-persona-studio").querySelectorAll("canvas")).toHaveLength(1);

    // Final unmount releases the remaining single hero context.
    unmount();
    expect(heroRecord.loseContext).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("visi-persona-studio")).toBeNull();
    expect(screen.queryByTestId("studio-persona")).toBeNull();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });
});
