import { z } from "zod";
import {
  ACCENT_NAMES,
  ACTIVITY_NAMES,
  FEELING_NAMES,
  FIGURE_NAMES,
  type AccentName,
  type Activity,
  type FeelingName,
  type FigureName,
} from "visi-react";
import type { ReleaseGate } from "./comparison";
import type { Verdict } from "./schemas";

/**
 * Pure persona derivation, preference persistence, and WebGL capability checks
 * for the CallBench optional dashboard persona (`visi-react@0.2.0`).
 *
 * The persona only mirrors saved evaluator verdicts and derived gate state; it
 * never alters, overrides, or hides verdicts, findings, or gate decisions.
 */

export const PERSONA_STORAGE_KEY = "callbench:persona:v1";

export const HEX_TINT_REGEX = /^#[0-9a-fA-F]{6}$/;

export const DEFAULT_PERSONA_FIGURE: FigureName = "visitor";

/** Concise human labels for all seven `visi-react` figures. */
export const PERSONA_FIGURE_LABELS: Record<FigureName, string> = {
  visitor: "Visitor",
  lantern: "Lantern",
  sentinel: "Sentinel",
  warden: "Warden",
  keeper: "Keeper",
  sprout: "Sprout",
  flame: "Flame",
};

/** Ordered switcher entries (all seven `FIGURE_NAMES`). */
export const PERSONA_FIGURE_OPTIONS: ReadonlyArray<{
  figure: FigureName;
  label: string;
}> = [
  { figure: "keeper", label: PERSONA_FIGURE_LABELS.keeper },
  { figure: "visitor", label: PERSONA_FIGURE_LABELS.visitor },
  { figure: "sprout", label: PERSONA_FIGURE_LABELS.sprout },
  { figure: "sentinel", label: PERSONA_FIGURE_LABELS.sentinel },
  { figure: "lantern", label: PERSONA_FIGURE_LABELS.lantern },
  { figure: "flame", label: PERSONA_FIGURE_LABELS.flame },
  { figure: "warden", label: PERSONA_FIGURE_LABELS.warden },
];

export interface PersonaTintSwatch {
  hex: string;
  label: string;
}

/** Curated high-contrast tints that stay vibrant against the dark Visi stage. */
export const PERSONA_TINT_SWATCHES: ReadonlyArray<PersonaTintSwatch> = [
  { hex: "#3B82F6", label: "Blue" },
  { hex: "#22D3EE", label: "Cyan" },
  { hex: "#14B8A6", label: "Teal" },
  { hex: "#10B981", label: "Emerald" },
  { hex: "#84CC16", label: "Lime" },
  { hex: "#EAB308", label: "Amber" },
  { hex: "#F97316", label: "Orange" },
  { hex: "#EF4444", label: "Coral Red" },
  { hex: "#EC4899", label: "Rose Pink" },
  { hex: "#A855F7", label: "Violet" },
  { hex: "#6366F1", label: "Indigo" },
  { hex: "#94A3B8", label: "Slate Silver" },
];

export interface PersonaFeelingOption {
  feeling: FeelingName;
  label: string;
  dotColor: string;
}

/** All eleven `visi-react` feelings with a label and indicator dot colour. */
export const PERSONA_FEELING_OPTIONS: ReadonlyArray<PersonaFeelingOption> = [
  { feeling: "calm", label: "Calm", dotColor: "#22D3EE" },
  { feeling: "warm", label: "Warm", dotColor: "#FB923C" },
  { feeling: "curious", label: "Curious", dotColor: "#A78BFA" },
  { feeling: "unsure", label: "Unsure", dotColor: "#FBBF24" },
  { feeling: "delighted", label: "Delighted", dotColor: "#34D399" },
  { feeling: "startled", label: "Startled", dotColor: "#F472B6" },
  { feeling: "angry", label: "Angry", dotColor: "#EF4444" },
  { feeling: "deflated", label: "Deflated", dotColor: "#94A3B8" },
  { feeling: "docile", label: "Docile", dotColor: "#6EE7B7" },
  { feeling: "disdainful", label: "Disdainful", dotColor: "#C084FC" },
  { feeling: "neutral", label: "Neutral", dotColor: "#CBD5E1" },
];

export const PERSONA_FEELING_LABELS: Record<FeelingName, string> = Object.fromEntries(
  PERSONA_FEELING_OPTIONS.map((option) => [option.feeling, option.label]),
) as Record<FeelingName, string>;

export interface PersonaActivityOption {
  activity: Activity;
  label: string;
}

/** All five `visi-react` activities with short labels. */
export const PERSONA_ACTIVITY_OPTIONS: ReadonlyArray<PersonaActivityOption> = [
  { activity: "idle", label: "Idle" },
  { activity: "listening", label: "Listen" },
  { activity: "thinking", label: "Think" },
  { activity: "speaking", label: "Speak" },
  { activity: "working", label: "Work" },
];

export const PERSONA_ACTIVITY_LABELS: Record<Activity, string> = Object.fromEntries(
  PERSONA_ACTIVITY_OPTIONS.map((option) => [option.activity, option.label]),
) as Record<Activity, string>;

/** Accent pool rotated by the Visi Lab / Gate Hero `Talk` controls. */
export const TALK_ACCENT_POOL: ReadonlyArray<AccentName> = [
  "up-nod",
  "soft-nod",
  "body-lift",
  "eye-lead",
];

// Keep these runtime arrays referenced so catalogue completeness stays verifiable.
export const PERSONA_FEELING_NAMES = FEELING_NAMES;
export const PERSONA_ACTIVITY_NAMES = ACTIVITY_NAMES;

export interface PersonaPreference {
  enabled: boolean;
  figure: FigureName;
  tint: string | null;
}

export const DEFAULT_PERSONA_PREFERENCE: Readonly<PersonaPreference> = {
  enabled: true,
  figure: DEFAULT_PERSONA_FIGURE,
  tint: null,
};

export const PersonaPreferenceSchema = z.object({
  enabled: z.boolean(),
  figure: z.enum(FIGURE_NAMES as [FigureName, ...FigureName[]]),
  tint: z.string().regex(HEX_TINT_REGEX).nullable().optional().default(null),
});

function normalizeTint(tint: string | null | undefined): string | null {
  if (tint === null || tint === undefined) return null;
  return tint.toUpperCase();
}

function defaultPreference(): PersonaPreference {
  return {
    enabled: DEFAULT_PERSONA_PREFERENCE.enabled,
    figure: DEFAULT_PERSONA_PREFERENCE.figure,
    tint: DEFAULT_PERSONA_PREFERENCE.tint,
  };
}

/** Reads the persisted persona preference; malformed data or storage errors fall back safely. */
export function loadPersonaPreference(): PersonaPreference {
  try {
    const raw = window.localStorage.getItem(PERSONA_STORAGE_KEY);
    if (raw === null) return defaultPreference();
    const parsed: unknown = JSON.parse(raw);
    const validated = PersonaPreferenceSchema.safeParse(parsed);
    if (!validated.success) return defaultPreference();
    return {
      enabled: validated.data.enabled,
      figure: validated.data.figure,
      tint: normalizeTint(validated.data.tint),
    };
  } catch {
    return defaultPreference();
  }
}

/**
 * Persists the persona preference. Returns `null` on success, or a non-fatal
 * warning string when validation or storage fails. Never throws.
 */
export function savePersonaPreference(preference: PersonaPreference): string | null {
  const validated = PersonaPreferenceSchema.safeParse(preference);
  if (!validated.success) {
    return "Persona preference was invalid and was not saved.";
  }
  try {
    window.localStorage.setItem(
      PERSONA_STORAGE_KEY,
      JSON.stringify({
        enabled: validated.data.enabled,
        figure: validated.data.figure,
        tint: normalizeTint(validated.data.tint),
      }),
    );
    return null;
  } catch {
    return "localStorage is unavailable; persona preference is kept in memory for this session only.";
  }
}

export interface PersonaExpression {
  feeling: FeelingName;
  activity: Activity;
  accent: AccentName | null;
}

export type GateLoadState = "loading" | "ready" | "invalid" | "empty";

export interface GatePersonaExpressionInput {
  loadState: GateLoadState;
  gate: ReleaseGate | null;
  risingAverageWithRegression: boolean;
  fixedCount: number;
}

/** Derives the Gate Strip persona expression from saved/derived gate state only. */
export function deriveGatePersonaExpression({
  loadState,
  gate,
  risingAverageWithRegression,
  fixedCount,
}: GatePersonaExpressionInput): PersonaExpression {
  if (loadState === "loading") {
    return { feeling: "curious", activity: "working", accent: null };
  }
  if (loadState === "invalid") {
    return { feeling: "startled", activity: "idle", accent: null };
  }
  if (loadState === "empty") {
    return { feeling: "neutral", activity: "idle", accent: null };
  }
  if (gate === "BLOCK" && risingAverageWithRegression) {
    return { feeling: "startled", activity: "idle", accent: null };
  }
  if (gate === "BLOCK") {
    return { feeling: "deflated", activity: "idle", accent: null };
  }
  if (gate === "HOLD") {
    return { feeling: "unsure", activity: "thinking", accent: null };
  }
  if (gate === "CLEAR" && fixedCount > 0) {
    return { feeling: "warm", activity: "idle", accent: null };
  }
  if (gate === "CLEAR") {
    return { feeling: "calm", activity: "idle", accent: null };
  }
  return { feeling: "neutral", activity: "idle", accent: null };
}

export type CitationState = "none" | "jumped" | "unavailable";

export interface InspectorPersonaExpressionInput {
  verdict: Verdict | null | undefined;
  ruleIds: readonly string[];
  hasContradiction: boolean;
  incomplete: boolean;
  citationState: CitationState;
}

/**
 * Derives the Case Inspector persona expression.
 *
 * `citationState` is evaluated first so citation clicks react immediately.
 * Otherwise Fail and Error are evaluated ahead of `incomplete`, so a failing
 * attempt with partial artifacts never softens into an "unsure" expression.
 */
export function deriveInspectorPersonaExpression({
  verdict,
  ruleIds,
  hasContradiction,
  incomplete,
  citationState,
}: InspectorPersonaExpressionInput): PersonaExpression {
  if (citationState === "unavailable") {
    return { feeling: "unsure", activity: "thinking", accent: null };
  }
  if (citationState === "jumped") {
    return { feeling: "curious", activity: "listening", accent: "glance" };
  }
  if (verdict === "Fail" && (hasContradiction || ruleIds.includes("false_confirmation"))) {
    return { feeling: "startled", activity: "speaking", accent: null };
  }
  if (verdict === "Fail") {
    return { feeling: "deflated", activity: "working", accent: null };
  }
  if (verdict === "Error") {
    return { feeling: "startled", activity: "idle", accent: null };
  }
  if (verdict === "Review" || incomplete) {
    return { feeling: "unsure", activity: "thinking", accent: null };
  }
  if (verdict === "Pass") {
    return { feeling: "warm", activity: "speaking", accent: "soft-nod" };
  }
  return { feeling: "neutral", activity: "idle", accent: null };
}

const LISTENING_ACCENTS: ReadonlyArray<AccentName> = ["soft-nod", "tilt", "shake", "glance"];

/**
 * Enforces `visi-react`'s accent legality rule: accents only trigger while
 * speaking, or while listening with one of the four explicit listening accents.
 * Idle, thinking, and working never trigger accents.
 */
export function canTriggerAccent(
  activity: Activity,
  accent: AccentName | null | undefined,
): boolean {
  if (accent === null || accent === undefined) return false;
  if (!ACCENT_NAMES.includes(accent)) return false;
  if (activity === "speaking") return true;
  if (activity === "listening") return LISTENING_ACCENTS.includes(accent);
  return false;
}

interface WebGLSupportCache {
  hasCtor: boolean;
  getContext: typeof HTMLCanvasElement.prototype.getContext | null;
  result: boolean;
}

let webglSupportCache: WebGLSupportCache | null = null;

/**
 * Cached WebGL probe keyed by the WebGL constructors and the current
 * `HTMLCanvasElement.prototype.getContext` reference. Real browsers probe once
 * per page load; Vitest `vi.stubGlobal` / `vi.spyOn(getContext)` swaps the key
 * and automatically invalidates the cache. `detectWebGLSupport()` stays uncached.
 */
export function getCachedWebGLSupport(): boolean {
  const hasCtor =
    typeof WebGLRenderingContext !== "undefined" || typeof WebGL2RenderingContext !== "undefined";
  const getContext =
    typeof HTMLCanvasElement !== "undefined" ? HTMLCanvasElement.prototype.getContext : null;
  if (
    webglSupportCache !== null &&
    webglSupportCache.hasCtor === hasCtor &&
    webglSupportCache.getContext === getContext
  ) {
    return webglSupportCache.result;
  }
  const result = detectWebGLSupport();
  webglSupportCache = { hasCtor, getContext, result };
  return result;
}

/**
 * Probes offscreen canvas WebGL availability without leaking a GPU context and
 * without ever logging to the console. Returns `false` in jsdom/no-WebGL.
 */
export function detectWebGLSupport(): boolean {
  if (typeof document === "undefined") return false;
  // Browsers expose these constructors whenever WebGL is implemented; jsdom does
  // not, and its unimplemented getContext() probe would emit an error to stderr.
  if (typeof WebGLRenderingContext === "undefined" && typeof WebGL2RenderingContext === "undefined") {
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    if (!gl) return false;
    try {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      // Losing the probe context is best-effort and never fatal.
    }
    return true;
  } catch {
    return false;
  }
}
