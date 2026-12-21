import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PERSONA_FIGURE,
  DEFAULT_PERSONA_PREFERENCE,
  HEX_TINT_REGEX,
  PERSONA_ACTIVITY_OPTIONS,
  PERSONA_FEELING_OPTIONS,
  PERSONA_FIGURE_LABELS,
  PERSONA_FIGURE_OPTIONS,
  PERSONA_STORAGE_KEY,
  PERSONA_TINT_SWATCHES,
  TALK_ACCENT_POOL,
  canTriggerAccent,
  deriveGatePersonaExpression,
  deriveInspectorPersonaExpression,
  detectWebGLSupport,
  loadPersonaPreference,
  savePersonaPreference,
} from "@/lib/persona";

describe("persona gate expression derivation", () => {
  const base = {
    loadState: "ready" as const,
    gate: "CLEAR" as const,
    risingAverageWithRegression: false,
    fixedCount: 0,
  };

  it("covers every gate branch in precedence order", () => {
    expect(
      deriveGatePersonaExpression({
        ...base,
        loadState: "loading",
        gate: "BLOCK",
        risingAverageWithRegression: true,
        fixedCount: 99,
      }),
    ).toEqual({ feeling: "curious", activity: "working", accent: null });
    expect(
      deriveGatePersonaExpression({
        ...base,
        loadState: "invalid",
        gate: "CLEAR",
      }),
    ).toEqual({ feeling: "startled", activity: "idle", accent: null });
    expect(
      deriveGatePersonaExpression({
        ...base,
        loadState: "empty",
        gate: "CLEAR",
      }),
    ).toEqual({ feeling: "neutral", activity: "idle", accent: null });
    expect(
      deriveGatePersonaExpression({
        ...base,
        gate: "BLOCK",
        risingAverageWithRegression: true,
        fixedCount: 3,
      }),
    ).toEqual({ feeling: "startled", activity: "idle", accent: null });
    expect(
      deriveGatePersonaExpression({
        ...base,
        gate: "BLOCK",
      }),
    ).toEqual({ feeling: "deflated", activity: "idle", accent: null });
    expect(
      deriveGatePersonaExpression({
        ...base,
        gate: "HOLD",
      }),
    ).toEqual({ feeling: "unsure", activity: "thinking", accent: null });
    expect(
      deriveGatePersonaExpression({
        ...base,
        gate: "CLEAR",
        fixedCount: 2,
      }),
    ).toEqual({ feeling: "warm", activity: "idle", accent: null });
    expect(deriveGatePersonaExpression(base)).toEqual({
      feeling: "calm",
      activity: "idle",
      accent: null,
    });
  });

  it("falls back to neutral when ready without a gate", () => {
    expect(deriveGatePersonaExpression({ ...base, gate: null })).toEqual({
      feeling: "neutral",
      activity: "idle",
      accent: null,
    });
  });
});

describe("persona inspector expression derivation", () => {
  const base = {
    verdict: "Pass" as const,
    ruleIds: [] as string[],
    hasContradiction: false,
    incomplete: false,
    citationState: "none" as const,
  };

  it("checks citation state first", () => {
    expect(
      deriveInspectorPersonaExpression({
        ...base,
        verdict: "Fail",
        citationState: "unavailable",
      }),
    ).toEqual({ feeling: "unsure", activity: "thinking", accent: null });
    expect(
      deriveInspectorPersonaExpression({
        ...base,
        verdict: "Fail",
        citationState: "jumped",
      }),
    ).toEqual({ feeling: "curious", activity: "listening", accent: "glance" });
  });

  it("covers Fail, false_confirmation, contradiction, incomplete, Review, Error, Pass, and null verdict branches", () => {
    expect(
      deriveInspectorPersonaExpression({
        ...base,
        verdict: "Fail",
        ruleIds: ["false_confirmation"],
        citationState: "none",
      }),
    ).toEqual({ feeling: "startled", activity: "speaking", accent: null });
    expect(
      deriveInspectorPersonaExpression({
        ...base,
        verdict: "Fail",
        hasContradiction: true,
        citationState: "none",
      }),
    ).toEqual({ feeling: "startled", activity: "speaking", accent: null });
    expect(
      deriveInspectorPersonaExpression({
        ...base,
        verdict: "Fail",
        citationState: "none",
      }),
    ).toEqual({ feeling: "deflated", activity: "working", accent: null });
    // Fail + incomplete stays Fail instead of softening into unsure.
    expect(
      deriveInspectorPersonaExpression({
        ...base,
        verdict: "Fail",
        incomplete: true,
        citationState: "none",
      }),
    ).toEqual({ feeling: "deflated", activity: "working", accent: null });
    expect(
      deriveInspectorPersonaExpression({
        ...base,
        verdict: "Fail",
        ruleIds: ["false_confirmation"],
        incomplete: true,
        citationState: "none",
      }),
    ).toEqual({ feeling: "startled", activity: "speaking", accent: null });
    // Error is also checked ahead of incomplete.
    expect(
      deriveInspectorPersonaExpression({
        ...base,
        verdict: "Error",
        incomplete: true,
        citationState: "none",
      }),
    ).toEqual({ feeling: "startled", activity: "idle", accent: null });
    expect(
      deriveInspectorPersonaExpression({
        ...base,
        verdict: "Review",
        citationState: "none",
      }),
    ).toEqual({ feeling: "unsure", activity: "thinking", accent: null });
    expect(
      deriveInspectorPersonaExpression({
        ...base,
        verdict: "Pass",
        incomplete: true,
        citationState: "none",
      }),
    ).toEqual({ feeling: "unsure", activity: "thinking", accent: null });
    expect(deriveInspectorPersonaExpression(base)).toEqual({
      feeling: "warm",
      activity: "speaking",
      accent: "soft-nod",
    });
    expect(
      deriveInspectorPersonaExpression({
        ...base,
        verdict: "Error",
        citationState: "none",
      }),
    ).toEqual({ feeling: "startled", activity: "idle", accent: null });
    expect(
      deriveInspectorPersonaExpression({
        ...base,
        verdict: null,
        citationState: "none",
      }),
    ).toEqual({ feeling: "neutral", activity: "idle", accent: null });
    expect(
      deriveInspectorPersonaExpression({
        ...base,
        verdict: null,
        incomplete: true,
        citationState: "none",
      }),
    ).toEqual({ feeling: "unsure", activity: "thinking", accent: null });
  });
});

describe("canTriggerAccent accent legality", () => {
  it("allows any accent while speaking and only listening accents while listening", () => {
    expect(canTriggerAccent("speaking", "soft-nod")).toBe(true);
    expect(canTriggerAccent("speaking", "hard-nod")).toBe(true);
    expect(canTriggerAccent("speaking", "shake")).toBe(true);
    expect(canTriggerAccent("listening", "soft-nod")).toBe(true);
    expect(canTriggerAccent("listening", "tilt")).toBe(true);
    expect(canTriggerAccent("listening", "shake")).toBe(true);
    expect(canTriggerAccent("listening", "glance")).toBe(true);
    expect(canTriggerAccent("listening", "hard-nod")).toBe(false);
    expect(canTriggerAccent("listening", "look-away")).toBe(false);
  });

  it("rejects accents on idle, thinking, and working, and rejects empty accents", () => {
    expect(canTriggerAccent("idle", "soft-nod")).toBe(false);
    expect(canTriggerAccent("thinking", "glance")).toBe(false);
    expect(canTriggerAccent("working", "soft-nod")).toBe(false);
    expect(canTriggerAccent("speaking", null)).toBe(false);
    expect(canTriggerAccent("listening", null)).toBe(false);
    expect(canTriggerAccent("speaking", undefined)).toBe(false);
    expect(
      canTriggerAccent("speaking", "not-an-accent" as unknown as "soft-nod"),
    ).toBe(false);
  });
});

describe("persona preference persistence and figure catalogue", () => {
  it("exposes all seven figures with concise labels and defaults to visitor", () => {
    expect(DEFAULT_PERSONA_FIGURE).toBe("visitor");
    expect(DEFAULT_PERSONA_PREFERENCE).toEqual({
      enabled: true,
      figure: "visitor",
      tint: null,
    });
    expect(PERSONA_STORAGE_KEY).toBe("callbench:persona:v1");
    expect(PERSONA_FIGURE_OPTIONS).toHaveLength(7);
    expect(PERSONA_FIGURE_OPTIONS.map((option) => option.figure).sort()).toEqual([
      "flame",
      "keeper",
      "lantern",
      "sentinel",
      "sprout",
      "visitor",
      "warden",
    ]);
    expect(PERSONA_FIGURE_LABELS).toMatchObject({
      visitor: "Visitor",
      lantern: "Lantern",
      sentinel: "Sentinel",
      warden: "Warden",
      keeper: "Keeper",
      sprout: "Sprout",
      flame: "Flame",
    });
  });

  it("round-trips preferences and recovers from malformed or invalid storage", () => {
    expect(loadPersonaPreference()).toEqual({ enabled: true, figure: "visitor", tint: null });
    expect(savePersonaPreference({ enabled: false, figure: "lantern", tint: null })).toBeNull();
    expect(window.localStorage.getItem(PERSONA_STORAGE_KEY)).toBe(
      JSON.stringify({ enabled: false, figure: "lantern", tint: null }),
    );
    expect(loadPersonaPreference()).toEqual({
      enabled: false,
      figure: "lantern",
      tint: null,
    });

    window.localStorage.setItem(PERSONA_STORAGE_KEY, "{not json");
    expect(loadPersonaPreference()).toEqual({ enabled: true, figure: "visitor", tint: null });

    window.localStorage.setItem(
      PERSONA_STORAGE_KEY,
      JSON.stringify({ enabled: true, figure: "not-a-figure" }),
    );
    expect(loadPersonaPreference()).toEqual({ enabled: true, figure: "visitor", tint: null });

    window.localStorage.setItem(
      PERSONA_STORAGE_KEY,
      JSON.stringify({ enabled: "yes", figure: "visitor" }),
    );
    expect(loadPersonaPreference()).toEqual({ enabled: true, figure: "visitor", tint: null });
  });

  it("defaults legacy preferences without tint and round-trips uppercase hex tints", () => {
    window.localStorage.setItem(
      PERSONA_STORAGE_KEY,
      JSON.stringify({ enabled: true, figure: "visitor" }),
    );
    expect(loadPersonaPreference()).toEqual({ enabled: true, figure: "visitor", tint: null });

    expect(
      savePersonaPreference({ enabled: true, figure: "flame", tint: "#22d3ee" }),
    ).toBeNull();
    expect(window.localStorage.getItem(PERSONA_STORAGE_KEY)).toBe(
      JSON.stringify({ enabled: true, figure: "flame", tint: "#22D3EE" }),
    );
    expect(loadPersonaPreference()).toEqual({
      enabled: true,
      figure: "flame",
      tint: "#22D3EE",
    });

    window.localStorage.setItem(
      PERSONA_STORAGE_KEY,
      JSON.stringify({ enabled: true, figure: "sprout", tint: "blue" }),
    );
    expect(loadPersonaPreference()).toEqual({ enabled: true, figure: "visitor", tint: null });

    window.localStorage.setItem(
      PERSONA_STORAGE_KEY,
      JSON.stringify({ enabled: true, figure: "sprout", tint: "#12345" }),
    );
    expect(loadPersonaPreference()).toEqual({ enabled: true, figure: "visitor", tint: null });

    expect(HEX_TINT_REGEX.test("#3B82F6")).toBe(true);
    expect(HEX_TINT_REGEX.test("#3b82f6")).toBe(true);
    expect(HEX_TINT_REGEX.test("#3B82F")).toBe(false);
    expect(
      savePersonaPreference({
        enabled: true,
        figure: "visitor",
        tint: "not-hex",
      }),
    ).toMatch(/invalid/);
  });

  it("exports the 12 tint swatches, 11 feelings, 5 activities, and talk accent pool", () => {
    expect(PERSONA_TINT_SWATCHES).toHaveLength(12);
    expect(PERSONA_TINT_SWATCHES[0]).toEqual({ hex: "#3B82F6", label: "Blue" });
    expect(PERSONA_TINT_SWATCHES.map((swatch) => swatch.hex)).toEqual([
      "#3B82F6",
      "#22D3EE",
      "#14B8A6",
      "#10B981",
      "#84CC16",
      "#EAB308",
      "#F97316",
      "#EF4444",
      "#EC4899",
      "#A855F7",
      "#6366F1",
      "#94A3B8",
    ]);
    expect(PERSONA_FEELING_OPTIONS).toHaveLength(11);
    expect(PERSONA_FEELING_OPTIONS.map((option) => option.feeling)).toEqual([
      "calm",
      "warm",
      "curious",
      "unsure",
      "delighted",
      "startled",
      "angry",
      "deflated",
      "docile",
      "disdainful",
      "neutral",
    ]);
    for (const option of PERSONA_FEELING_OPTIONS) {
      expect(option.label.length).toBeGreaterThan(0);
      expect(option.dotColor).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }
    expect(PERSONA_ACTIVITY_OPTIONS.map((option) => option.activity)).toEqual([
      "idle",
      "listening",
      "thinking",
      "speaking",
      "working",
    ]);
    expect(PERSONA_ACTIVITY_OPTIONS.map((option) => option.label)).toEqual([
      "Idle",
      "Listen",
      "Think",
      "Speak",
      "Work",
    ]);
    expect(TALK_ACCENT_POOL).toEqual(["up-nod", "soft-nod", "body-lift", "eye-lead"]);
  });

  it("never throws when localStorage reads or writes fail", () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    expect(loadPersonaPreference()).toEqual({ enabled: true, figure: "visitor", tint: null });
    getItemSpy.mockRestore();

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QUOTA_EXCEEDED");
    });
    const warning = savePersonaPreference({ enabled: true, figure: "sentinel", tint: null });
    expect(typeof warning).toBe("string");
    expect(warning).toMatch(/localStorage is unavailable/);
    setItemSpy.mockRestore();
  });
});

describe("detectWebGLSupport", () => {
  it("returns false cleanly in jsdom with zero console.error", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(detectWebGLSupport()).toBe(false);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("returns false cleanly when getContext throws, with zero console.error", () => {
    vi.stubGlobal("WebGLRenderingContext", function WebGLRenderingContext() {});
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const spy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation((() => {
        throw new Error("webgl disabled");
      }) as unknown as HTMLCanvasElement["getContext"]);
    expect(detectWebGLSupport()).toBe(false);
    expect(consoleError).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("releases a probed WebGL context via WEBGL_lose_context without leaking it", () => {
    vi.stubGlobal("WebGL2RenderingContext", function WebGL2RenderingContext() {});
    const loseContext = vi.fn();
    const getExtension = vi.fn(() => ({ loseContext }));
    const fakeGl = { getExtension };
    const spy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation((() => fakeGl) as unknown as HTMLCanvasElement["getContext"]);
    expect(detectWebGLSupport()).toBe(true);
    expect(getExtension).toHaveBeenCalledWith("WEBGL_lose_context");
    expect(loseContext).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
