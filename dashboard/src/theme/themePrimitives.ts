import type { PaletteColor, Shadows, TypographyVariantsOptions } from "@mui/material/styles";

export const FONT_SANS =
  '"IBM Plex Sans Variable", "IBM Plex Sans", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
export const FONT_MONO =
  '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

export interface SemanticToken {
  main: string;
  light: string;
  dark: string;
  contrastText: string;
  bg: string;
}

declare module "@mui/material/styles" {
  interface PaletteColor {
    bg?: string;
  }

  interface SimplePaletteColorOptions {
    bg?: string;
  }

  interface Palette {
    pass: SemanticToken;
    fail: SemanticToken;
    review: SemanticToken;
    "prov-live": SemanticToken;
    "prov-scripted": SemanticToken;
    competitor: SemanticToken;
    focusRing: SemanticToken;
    surfaceSubtle: SemanticToken;
    personaStage: SemanticToken;
  }

  interface PaletteOptions {
    pass?: SemanticToken;
    fail?: SemanticToken;
    review?: SemanticToken;
    "prov-live"?: SemanticToken;
    "prov-scripted"?: SemanticToken;
    competitor?: SemanticToken;
    focusRing?: SemanticToken;
    surfaceSubtle?: SemanticToken;
    personaStage?: SemanticToken;
  }
}

function token(main: string, bg: string, contrastText = "#FFFFFF", light = main, dark = main): SemanticToken {
  return { main, light, dark, contrastText, bg };
}

/** CallBench WCAG AA Appointment Desk porcelain + fired-orange palette — light scheme. */
export const lightPalette = {
  primary: {
    main: "#CB3C12",
    light: "#E05226",
    dark: "#9A2B0C",
    contrastText: "#FFFFFF",
    bg: "#FDECE5",
  },
  secondary: {
    main: "#5D574F",
    light: "#787066",
    dark: "#201E1B",
    contrastText: "#FFFFFF",
  },
  background: {
    default: "#F8F5EE",
    paper: "#FFFFFF",
  },
  text: {
    primary: "#201E1B",
    secondary: "#5D574F",
  },
  divider: "#DDD6C9",
  error: {
    main: "#9F1239",
    light: "#BE123C",
    dark: "#881337",
    contrastText: "#FFFFFF",
    bg: "#FFF1F2",
  },
  warning: {
    main: "#92400E",
    light: "#B45309",
    dark: "#78350F",
    contrastText: "#FFFFFF",
    bg: "#FFFBEB",
  },
  success: {
    main: "#096746",
    light: "#0D7D55",
    dark: "#064E3B",
    contrastText: "#FFFFFF",
    bg: "#ECFDF5",
  },
  info: {
    main: "#9A3412",
    light: "#C2410C",
    dark: "#7C2D12",
    contrastText: "#FFFFFF",
    bg: "#FFF2EB",
  },
  pass: token("#096746", "#ECFDF5"),
  fail: token("#B42318", "#FEF2F2"),
  review: token("#92400E", "#FFFBEB"),
  "prov-live": token("#0F766E", "#F0FDFA"),
  "prov-scripted": token("#9A3412", "#FFF2EB"),
  competitor: token("#57534E", "#F5F3EF"),
  focusRing: token("#C2350E", "#FDECE5"),
  surfaceSubtle: token("#F0ECE3", "#F0ECE3"),
  personaStage: token("#ECE6DA", "#ECE6DA", "#201E1B"),
} satisfies Record<string, unknown>;

/** CallBench WCAG AA OLED obsidian + neutral grey cards + fired-orange palette — dark scheme. */
export const darkPalette = {
  primary: {
    main: "#D9481A",
    light: "#FFB88C",
    dark: "#BC320C",
    contrastText: "#FFFFFF",
    bg: "rgba(217, 72, 26, 0.20)",
  },
  secondary: {
    main: "#A8A39B",
    light: "#D4CFC7",
    dark: "#78736C",
    contrastText: "#000000",
  },
  background: {
    default: "#000000",
    paper: "#0D0D0F",
  },
  text: {
    primary: "#F7F5F0",
    secondary: "#A8A39B",
  },
  divider: "#1F1F23",
  error: {
    main: "#FDA4AF",
    light: "#FECDD3",
    dark: "#FB7185",
    contrastText: "#2E0812",
    bg: "#2E1019",
  },
  warning: {
    main: "#FCD34D",
    light: "#FDE68A",
    dark: "#F59E0B",
    contrastText: "#1C1404",
    bg: "#2B1E08",
  },
  success: {
    main: "#6EE7B7",
    light: "#A7F3D0",
    dark: "#34D399",
    contrastText: "#052E22",
    bg: "#0B261D",
  },
  info: {
    main: "#FFB88C",
    light: "#FFD5B8",
    dark: "#E0703B",
    contrastText: "#1E0D06",
    bg: "#261710",
  },
  pass: token("#6EE7B7", "#0B261D", "#052E22"),
  fail: token("#FCA5A5", "#2E1214", "#2A0B0E"),
  review: token("#FCD34D", "#2B1E08", "#1C1404"),
  "prov-live": token("#5EEAD4", "#0C2424", "#06231F"),
  "prov-scripted": token("#FFB88C", "#261710", "#1E0D06"),
  competitor: token("#D4D4D8", "#161619", "#0C0C0E"),
  focusRing: token("#FFB88C", "#2A1912", "#0D0D0F"),
  surfaceSubtle: token("#141417", "#141417"),
  personaStage: token("#050506", "#050506", "#F7F5F0"),
} satisfies Record<string, unknown>;

export const typography: TypographyVariantsOptions = {
  fontFamily: FONT_SANS,
  fontSize: 14,
  htmlFontSize: 16,
  h1: { fontWeight: 700, fontSize: "1.5rem", lineHeight: 1.25, letterSpacing: "-0.02em" },
  h2: { fontWeight: 700, fontSize: "1.25rem", lineHeight: 1.3, letterSpacing: "-0.015em" },
  h3: { fontWeight: 600, fontSize: "1.05rem", lineHeight: 1.35 },
  h4: { fontWeight: 600, fontSize: "0.95rem", lineHeight: 1.4 },
  h5: { fontWeight: 600, fontSize: "0.875rem", lineHeight: 1.4 },
  h6: { fontWeight: 600, fontSize: "0.8125rem", lineHeight: 1.4 },
  subtitle1: { fontWeight: 600, fontSize: "0.875rem", lineHeight: 1.45 },
  subtitle2: { fontWeight: 600, fontSize: "0.78125rem", lineHeight: 1.45 },
  body1: { fontSize: "0.875rem", lineHeight: 1.55 },
  body2: { fontSize: "0.78125rem", lineHeight: 1.5 },
  caption: { fontSize: "0.6875rem", lineHeight: 1.45 },
  overline: {
    fontSize: "0.6875rem",
    fontWeight: 600,
    letterSpacing: "0.06em",
    lineHeight: 1.4,
    textTransform: "uppercase",
  },
  button: { fontWeight: 600, textTransform: "none" },
};

/** Warm carbon multi-layer elevation ladder. */
export const shadows = [
  "none",
  "0 1px 2px rgba(32, 30, 27, 0.08)",
  "0 2px 6px -1px rgba(32, 30, 27, 0.10)",
  "0 4px 12px -4px rgba(32, 30, 27, 0.14)",
  "0 6px 18px -8px rgba(32, 30, 27, 0.16)",
  "0 8px 24px -12px rgba(32, 30, 27, 0.18)",
  "0 10px 28px -12px rgba(32, 30, 27, 0.20)",
  "0 12px 32px -14px rgba(32, 30, 27, 0.22)",
  "0 14px 36px -14px rgba(32, 30, 27, 0.24)",
  "0 16px 40px -16px rgba(32, 30, 27, 0.26)",
  ...Array.from({ length: 15 }, (_, index) => `0 ${index + 18}px ${44 + index * 2}px -16px rgba(32, 30, 27, 0.28)`),
] as unknown as Shadows;

export const shape = { borderRadius: 12 };

export const focusOutlineSx = {
  outline: "2px solid var(--cb-palette-focusRing-main, #C2350E)",
  outlineOffset: 2,
};

export type SemanticPaletteKey =
  | "pass"
  | "fail"
  | "review"
  | "error"
  | "prov-live"
  | "prov-scripted"
  | "competitor"
  | "focusRing"
  | "surfaceSubtle"
  | "personaStage";

/** Narrow helper for components reading semantic CSS variables with light fallbacks. */
export function cssToken(key: SemanticPaletteKey, part: "main" | "bg" | "contrastText" | "mainChannel"): string {
  return `var(--cb-palette-${key}-${part})`;
}

/** Fallback-aware helper used by standalone SVG portraits rendered outside theme injection. */
export function resolveToneColor(toneKey: "pass" | "fail" | "review" | "error" | "prov-live" | "prov-scripted" | "competitor"): string {
  switch (toneKey) {
    case "pass":
      return "#6EE7B7";
    case "fail":
      return "#FCA5A5";
    case "review":
      return "#FCD34D";
    case "error":
      return "#FDA4AF";
    case "prov-live":
      return "#5EEAD4";
    case "prov-scripted":
      return "#FFB88C";
    case "competitor":
      return "#D4D4D8";
  }
}

export type { PaletteColor };
