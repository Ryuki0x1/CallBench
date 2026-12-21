import type { ClaimVerdict, ConversationEvidence, Severity, Verdict } from "./schemas";
import type { DeltaClassification, ReleaseGate } from "./comparison";
import { FONT_MONO } from "@/theme/themePrimitives";

export type SemanticTone =
  | "pass"
  | "fail"
  | "review"
  | "error"
  | "neutral"
  | "prov-live"
  | "prov-scripted"
  | "competitor";

interface ToneStyle {
  color: string;
  bg: string;
  border: string;
}

const TONE_STYLES: Record<SemanticTone, ToneStyle> = {
  pass: {
    color: "var(--cb-palette-pass-main, #096746)",
    bg: "var(--cb-palette-pass-bg, #ECFDF5)",
    border: "rgb(var(--cb-palette-pass-mainChannel, 9 103 70) / 0.45)",
  },
  fail: {
    color: "var(--cb-palette-fail-main, #B42318)",
    bg: "var(--cb-palette-fail-bg, #FEF2F2)",
    border: "rgb(var(--cb-palette-fail-mainChannel, 180 35 24) / 0.45)",
  },
  review: {
    color: "var(--cb-palette-review-main, #92400E)",
    bg: "var(--cb-palette-review-bg, #FFFBEB)",
    border: "rgb(var(--cb-palette-review-mainChannel, 146 64 14) / 0.45)",
  },
  error: {
    color: "var(--cb-palette-error-main, #9F1239)",
    bg: "var(--cb-palette-error-bg, #FFF1F2)",
    border: "rgb(var(--cb-palette-error-mainChannel, 159 18 57) / 0.45)",
  },
  neutral: {
    color: "var(--cb-palette-text-secondary, #5D574F)",
    bg: "var(--cb-palette-surfaceSubtle-main, #F0ECE3)",
    border: "var(--cb-palette-divider, #DDD6C9)",
  },
  "prov-live": {
    color: "var(--cb-palette-prov-live-main, #0F766E)",
    bg: "var(--cb-palette-prov-live-bg, #F0FDFA)",
    border: "rgb(var(--cb-palette-prov-live-mainChannel, 15 118 110) / 0.45)",
  },
  "prov-scripted": {
    color: "var(--cb-palette-prov-scripted-main, #9A3412)",
    bg: "var(--cb-palette-prov-scripted-bg, #FFF2EB)",
    border: "rgb(var(--cb-palette-prov-scripted-mainChannel, 154 52 18) / 0.45)",
  },
  competitor: {
    color: "var(--cb-palette-competitor-main, #57534E)",
    bg: "var(--cb-palette-competitor-bg, #F5F3EF)",
    border: "rgb(var(--cb-palette-competitor-mainChannel, 87 83 78) / 0.5)",
  },
};

export interface ToneSxStyle {
  color: string;
  backgroundColor: string;
  borderColor: string;
  borderStyle?: "dashed";
}

export interface ChipToneSxStyle extends ToneSxStyle {
  "& .MuiChip-label": { color: string };
}

/** Tone applied by a semantic MUI Chip variant. */
export function semanticChipSx(tone: SemanticTone, dashed = false): ChipToneSxStyle {
  const style = TONE_STYLES[tone];
  return {
    color: style.color,
    backgroundColor: style.bg,
    borderColor: style.border,
    ...(dashed ? { borderStyle: "dashed" as const } : {}),
    "& .MuiChip-label": { color: "inherit" },
  };
}

/** Tone applied to bordered semantic surfaces such as alerts and event rows. */
export function semanticSurfaceSx(tone: SemanticTone, dashed = false): ToneSxStyle {
  const style = TONE_STYLES[tone];
  return {
    color: style.color,
    backgroundColor: style.bg,
    borderColor: style.border,
    ...(dashed ? { borderStyle: "dashed" as const } : {}),
  };
}

export function semanticToneColor(tone: SemanticTone): string {
  return TONE_STYLES[tone].color;
}

export function semanticToneBg(tone: SemanticTone): string {
  return TONE_STYLES[tone].bg;
}

export function verdictTone(verdict: Verdict | null): SemanticTone {
  switch (verdict) {
    case "Pass":
      return "pass";
    case "Fail":
      return "fail";
    case "Review":
      return "review";
    case "Error":
      return "error";
    default:
      return "review";
  }
}

export function deltaTone(delta: DeltaClassification): SemanticTone {
  switch (delta) {
    case "Pass":
    case "Fixed":
      return "pass";
    case "Regressed":
    case "Persistent Fail":
      return "fail";
    case "Review":
    case "Missing Pair":
      return "review";
    case "Error":
      return "error";
  }
}

export function gateTone(gate: ReleaseGate): SemanticTone {
  switch (gate) {
    case "BLOCK":
      return "fail";
    case "HOLD":
      return "review";
    case "CLEAR":
      return "pass";
  }
}

export function claimVerdictTone(verdict: ClaimVerdict): SemanticTone {
  switch (verdict) {
    case "Match":
      return "pass";
    case "Contradiction":
      return "fail";
    case "Review":
      return "review";
  }
}

export function severityTone(severity: Severity): SemanticTone {
  switch (severity) {
    case "critical":
      return "fail";
    case "warning":
      return "review";
    case "error":
      return "error";
    case "info":
      return "neutral";
  }
}

export function conversationProvenanceTone(kind: string | null | undefined): SemanticTone {
  if (kind === "live_delivered_text") return "prov-live";
  if (kind === "scripted_delivered_text") return "prov-scripted";
  return "review";
}

export const monoTextSx = {
  fontFamily: FONT_MONO,
  fontVariantNumeric: "tabular-nums" as const,
};

export function provenanceShortLabel(kind: ConversationEvidence): string {
  switch (kind) {
    case "scripted_delivered_text":
      return "Scripted delivered text";
    case "live_delivered_text":
      return "Live delivered text";
    case "mixed_delivered_text":
      return "Mixed delivered text";
  }
}

export function formatOffsetMs(offsetMs: number): string {
  return `+${offsetMs.toLocaleString("en-US")} ms`;
}

export function formatNullableText(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "Not reported";
  return value;
}

export function formatNullableNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "Not reported";
  return value.toLocaleString("en-US");
}

export function formatDateField(value: string): string {
  // Deterministic UTC fixture timestamps are displayed verbatim in mono.
  return value;
}
