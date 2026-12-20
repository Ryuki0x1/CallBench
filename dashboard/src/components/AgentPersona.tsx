import {
  Component,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Box, type SxProps, type Theme } from "@mui/material";
import { useColorScheme } from "@mui/material/styles";
import {
  createVisi,
  Visi,
  type AccentName,
  type Activity,
  type FeelingName,
  type FigureName,
  type VisiStore,
} from "visi-react";
import {
  canTriggerAccent,
  getCachedWebGLSupport,
  PERSONA_FIGURE_LABELS,
  TALK_ACCENT_POOL,
} from "@/lib/persona";

export type PersonaFraming = "bust" | "face";

export type PersonaTarget =
  | { readonly current: Element | null }
  | { x: number; y: number }
  | null;

export const PERSONA_STAGE_LIGHT_COLOR = "#ECE6DA";
export const PERSONA_STAGE_DARK_COLOR = "#050506";
export const PERSONA_STAGE_COLOR = PERSONA_STAGE_DARK_COLOR;
export const PERSONA_THUMBNAIL_STAGE_COLOR = PERSONA_STAGE_DARK_COLOR;

function useResolvedStageMode(explicit?: "light" | "dark"): "light" | "dark" {
  const scheme = useColorScheme();
  if (explicit) return explicit;
  const effective = scheme.mode === "system" ? scheme.systemMode : scheme.mode;
  return effective === "dark" ? "dark" : "light";
}

export interface AgentPersonaProps {
  figure: FigureName;
  feeling: FeelingName;
  activity: Activity;
  accent?: AccentName | null;
  framing?: PersonaFraming;
  target?: PersonaTarget;
  tint?: string | null;
  followPointer?: boolean;
  talkNonce?: number;
  /** Optional measured voice loudness (0–1) while speaking; null lets Visi babble. */
  voiceLevel?: number | null;
  /** Paint the SVG fallback first and hydrate WebGL after rAF + mountDelayMs. Defaults on outside tests. */
  deferWebGL?: boolean;
  /** Extra delay after the first animation frame before creating <Visi>. */
  mountDelayMs?: number;
  stageMode?: "light" | "dark";
  className?: string;
  sx?: SxProps<Theme>;
  testId?: string;
  label?: string;
}

function applyActivity(controller: VisiStore, activity: Activity): void {
  if (activity === "listening") controller.listen();
  else if (activity === "thinking") controller.think();
  else if (activity === "speaking") controller.speak();
  else if (activity === "working") controller.work();
  else controller.idle();
}

/** Luminous per-figure accents matching CharacterAuraTile (overridden by tint). */
const FIGURE_ACCENTS: Record<FigureName, string> = {
  keeper: "#508CFF",
  visitor: "#12D3ED",
  sprout: "#FF8051",
  sentinel: "#AE52FF",
  lantern: "#FFB520",
  flame: "#FA3550",
  warden: "#12CD92",
};

const FIGURE_EYE_Y: Record<FigureName, number> = {
  keeper: 35,
  visitor: 36,
  sprout: 35,
  sentinel: 39,
  lantern: 37,
  flame: 39,
  warden: 39,
};

function FigureSilhouette({
  figure,
  headFill,
  bodyFill,
}: {
  figure: FigureName;
  headFill: string;
  bodyFill: string;
}) {
  switch (figure) {
    case "sentinel":
      return (
        <>
          <rect x="22" y="55" width="60" height="44" rx="15" fill={bodyFill} />
          <rect x="28" y="17" width="48" height="44" rx="11" fill={headFill} />
        </>
      );
    case "warden":
      return (
        <>
          <path d="M24 99V76a28 17 0 0 1 56 0v23Z" fill={bodyFill} />
          <path d="M28 61V41a24 24 0 0 1 48 0v20Z" fill={headFill} />
        </>
      );
    case "lantern":
      return (
        <>
          <path d="M35 100C37 69 43 56 52 56C61 56 67 69 69 100Z" fill={bodyFill} />
          <ellipse cx="52" cy="33" rx="21" ry="25" fill={headFill} />
        </>
      );
    case "flame":
      return (
        <>
          <path d="M35 100C37 74 43 61 52 61C61 61 67 74 69 100Z" fill={bodyFill} />
          <path
            d="M52 6C61 24 76 32 76 48C76 61 65 69 52 69C39 69 28 61 28 48C28 32 43 24 52 6Z"
            fill={headFill}
          />
        </>
      );
    case "visitor":
      return (
        <>
          <path d="M26 100Q30 52 52 52T78 100Z" fill={bodyFill} />
          <rect x="28" y="13" width="48" height="46" rx="22" fill={headFill} />
          <ellipse
            cx="52"
            cy="35"
            rx="36"
            ry="9"
            transform="rotate(-12 52 35)"
            stroke="#BFFAFF"
            strokeOpacity="0.78"
            strokeWidth="2.2"
            fill="none"
          />
        </>
      );
    case "keeper":
    case "sprout":
    default:
      return (
        <>
          <path d="M26 100Q30 45 52 45T78 100Z" fill={bodyFill} />
          <circle cx="52" cy="33" r="24" fill={headFill} />
        </>
      );
  }
}

function LuminousEyes({ y }: { y: number }) {
  const d = `M39 ${y}h7M58 ${y}h7`;
  return (
    <g aria-hidden="true">
      <path
        d={d}
        fill="none"
        stroke="#FFFFFF"
        strokeOpacity="0.2"
        strokeWidth="10"
        strokeLinecap="round"
      />
      <path d={d} fill="none" stroke="#FFFFFF" strokeWidth="3.4" strokeLinecap="round" />
    </g>
  );
}

function LuminousMouth({ feeling }: { feeling: FeelingName }) {
  const stroke = {
    fill: "none",
    stroke: "#FFFFFF",
    strokeOpacity: 0.82,
    strokeWidth: 2.4,
    strokeLinecap: "round" as const,
  };
  switch (feeling) {
    case "warm":
    case "delighted":
      return <path d="M45 52Q52 58 59 52" {...stroke} />;
    case "curious":
    case "startled":
    case "unsure":
      return <circle cx="52" cy="53" r="2.2" fill="#FFFFFF" fillOpacity="0.82" />;
    case "deflated":
    case "angry":
      return <path d="M45 56Q52 51 59 56" {...stroke} />;
    case "disdainful":
      return <path d="M45 54Q53 55 59 50" {...stroke} />;
    case "neutral":
      return <path d="M46 54H58" {...stroke} />;
    case "calm":
    case "docile":
    default:
      return <path d="M46 53Q52 57 58 53" {...stroke} />;
  }
}

/**
 * Shared luminous gradient silhouette art for both full persona fallbacks and
 * zero-WebGL thumbnails. No inner border `<rect>` — the surrounding surface
 * owns the single crisp border.
 */
function LuminousFigure({
  uid,
  figure,
  tint,
  feeling,
  active,
  showFace,
  transform,
}: {
  uid: string;
  figure: FigureName;
  tint: string | null;
  feeling: FeelingName;
  active: boolean;
  showFace: boolean;
  transform?: string;
}) {
  const normalizedTint = tint ? tint.toUpperCase() : null;
  const color = normalizedTint ?? FIGURE_ACCENTS[figure];
  const midColor = !normalizedTint && figure === "sprout" ? "#FF548B" : color;
  const headFill = `url(#${uid}-head)`;
  const bodyFill = `url(#${uid}-body)`;
  return (
    <>
      <defs>
        <radialGradient id={`${uid}-head`} cx="0.42" cy="0.28" r="0.75">
          <stop stopColor="#FFFFFF" />
          <stop offset="0.48" stopColor={midColor} />
          <stop offset="1" stopColor={color} />
        </radialGradient>
        <linearGradient id={`${uid}-body`} x2="0" y2="1">
          <stop stopColor={color} stopOpacity={active ? 0.95 : 0.85} />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </linearGradient>
        <radialGradient id={`${uid}-aura`} cx="0.5" cy="0.45" r="0.5">
          <stop stopColor={color} stopOpacity={active ? 0.42 : 0.32} />
          <stop offset="0.55" stopColor={color} stopOpacity="0.1" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="52" cy="48" r="52" fill={`url(#${uid}-aura)`} />
      <g transform={transform}>
        <FigureSilhouette figure={figure} headFill={headFill} bodyFill={bodyFill} />
        <LuminousEyes y={FIGURE_EYE_Y[figure]} />
        {showFace ? <LuminousMouth feeling={feeling} /> : null}
      </g>
    </>
  );
}

function FallbackPortrait({
  figure,
  feeling,
  framing,
  label,
  tint,
}: {
  figure: FigureName;
  feeling: FeelingName;
  framing: PersonaFraming;
  label: string;
  tint: string | null;
}) {
  const rawId = useId();
  const uid = `cb-fallback-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const headTransform =
    framing === "face" ? "translate(52 48) scale(1.22) translate(-52 -46)" : undefined;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox="0 0 104 104"
      style={{ display: "block", width: "100%", height: "100%" }}
      preserveAspectRatio="xMidYMid meet"
    >
      <title>{label}</title>
      <LuminousFigure
        uid={uid}
        figure={figure}
        tint={tint}
        feeling={feeling}
        active={false}
        showFace
        transform={headTransform}
      />
    </svg>
  );
}

export interface PersonaThumbnailProps {
  figure: FigureName;
  tint?: string | null;
  feeling?: FeelingName;
  active?: boolean;
  size?: number;
  stageMode?: "light" | "dark";
  className?: string;
  testId?: string;
  title?: string;
}

/**
 * Zero-WebGL-context character thumbnail. Distinct luminous gradient
 * silhouettes for all seven figures on warm porcelain (light) or obsidian (dark)
 * with subtle glowing eyes and a soft radial aura — no inner SVG border rect.
 */
export function PersonaThumbnail({
  figure,
  tint = null,
  feeling = "neutral",
  active = false,
  size = 44,
  stageMode,
  className,
  testId,
  title,
}: PersonaThumbnailProps) {
  const resolvedStageMode = useResolvedStageMode(stageMode);
  const rawId = useId();
  const uid = `cb-thumb-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const label = title ?? `${PERSONA_FIGURE_LABELS[figure]} character thumbnail`;
  return (
    <Box
      component="span"
      className={className}
      data-testid={testId}
      data-thumbnail-figure={figure}
      data-thumbnail-active={active ? "true" : "false"}
      sx={(theme) => ({
        display: "inline-flex",
        width: size,
        height: size,
        flexShrink: 0,
        overflow: "hidden",
        borderRadius: "8px",
        border: `1px solid ${resolvedStageMode === "dark" ? "#1F1F23" : "var(--cb-palette-divider, #DDD6C9)"}`,
        backgroundColor:
          resolvedStageMode === "dark" ? PERSONA_STAGE_DARK_COLOR : PERSONA_STAGE_LIGHT_COLOR,
        ...(active && {
          borderColor: resolvedStageMode === "dark" ? "#FFB88C" : "#CB3C12",
          boxShadow:
            resolvedStageMode === "dark"
              ? "0 0 0 2px rgba(255, 184, 140, 0.26)"
              : "0 0 0 2px rgba(203, 60, 18, 0.24)",
        }),
        ...(!stageMode
          ? theme.applyStyles("dark", {
              borderColor: "#1F1F23",
              backgroundColor: PERSONA_STAGE_DARK_COLOR,
              ...(active && {
                borderColor: "#FFB88C",
                boxShadow: "0 0 0 2px rgba(255, 184, 140, 0.26)",
              }),
            })
          : {}),
      })}
    >
      <svg
        role="img"
        aria-label={label}
        viewBox="0 0 104 104"
        width="100%"
        height="100%"
        preserveAspectRatio="xMidYMid meet"
        style={{ display: "block" }}
      >
        <title>{label}</title>
        <LuminousFigure
          uid={uid}
          figure={figure}
          tint={tint}
          feeling={feeling}
          active={active}
          showFace={false}
        />
      </svg>
    </Box>
  );
}

export interface PersonaGlyphProps {
  figure: FigureName;
  tint?: string | null;
  feeling?: FeelingName;
  active?: boolean;
  /** Decorative SVG (aria-hidden) for use inside a labelled button. */
  decorative?: boolean;
  label?: string;
}

/**
 * Pure inline-SVG luminous silhouette used directly inside square picker
 * buttons (no nested `[data-thumbnail-figure]` wrapper, zero `<canvas>`).
 */
export function PersonaGlyph({
  figure,
  tint = null,
  feeling = "neutral",
  active = false,
  decorative = false,
  label,
}: PersonaGlyphProps) {
  const rawId = useId();
  const uid = `cb-glyph-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg
      {...(decorative
        ? { "aria-hidden": true as const }
        : { role: "img" as const, "aria-label": label })}
      viewBox="0 0 104 104"
      width="100%"
      height="100%"
      preserveAspectRatio="xMidYMid meet"
      style={{ display: "block", width: "100%", height: "100%" }}
    >
      {!decorative && label ? <title>{label}</title> : null}
      <LuminousFigure
        uid={uid}
        figure={figure}
        tint={tint}
        feeling={feeling}
        active={active}
        showFace={false}
      />
    </svg>
  );
}

interface PersonaFrameProps {
  testId: string;
  figure: FigureName;
  feeling: FeelingName;
  activity: Activity;
  tint: string | null;
  renderer: "webgl" | "fallback";
  hydrated: boolean;
  stageMode: "light" | "dark";
  className?: string;
  sx?: SxProps<Theme>;
  children: ReactNode;
}

function PersonaFrame({
  testId,
  figure,
  feeling,
  activity,
  tint,
  renderer,
  hydrated,
  stageMode,
  className,
  sx,
  children,
}: PersonaFrameProps) {
  return (
    <Box
      data-testid={testId}
      data-persona-figure={figure}
      data-persona-feeling={feeling}
      data-persona-activity={activity}
      data-persona-tint={tint ?? "default"}
      data-persona-renderer={renderer}
      data-persona-hydrated={hydrated ? "true" : "false"}
      data-persona-stage={stageMode}
      data-persona-root="true"
      className={className}
      sx={[
        {
          position: "relative",
          display: "block",
          flexShrink: 0,
          width: 104,
          height: 104,
          overflow: "hidden",
          borderRadius: "8px",
          border: `1px solid ${stageMode === "dark" ? "#1F1F23" : "#DDD6C9"}`,
          backgroundColor:
            stageMode === "dark" ? PERSONA_STAGE_DARK_COLOR : PERSONA_STAGE_LIGHT_COLOR,
        },
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      {children}
    </Box>
  );
}

interface PersonaErrorBoundaryProps {
  fallback: ReactNode;
  children?: ReactNode;
}

interface PersonaErrorBoundaryState {
  hasError: boolean;
}

/**
 * Local error boundary so a render failure inside `<Visi>` degrades to the
 * static SVG portrait without breaking the surrounding dashboard.
 */
export class PersonaErrorBoundary extends Component<
  PersonaErrorBoundaryProps,
  PersonaErrorBoundaryState
> {
  state: PersonaErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): PersonaErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(): void {
    // Intentionally silent: the static fallback portrait takes over.
  }

  render(): ReactNode {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

interface PersonaControllerSnapshot {
  figure: FigureName;
  feeling: FeelingName;
  activity: Activity;
  accent: AccentName | null;
}

export function AgentPersona({
  figure,
  feeling,
  activity,
  accent = null,
  framing = "bust",
  target = null,
  tint = null,
  followPointer = true,
  talkNonce = 0,
  voiceLevel = null,
  deferWebGL,
  mountDelayMs = 0,
  stageMode,
  className,
  sx,
  testId = "agent-persona",
  label,
}: AgentPersonaProps) {
  const resolvedStageMode = useResolvedStageMode(stageMode);
  const normalizedTint = tint ? tint.toUpperCase() : null;
  const tintKey = normalizedTint ?? "default";
  const defer = deferWebGL ?? import.meta.env.MODE !== "test";
  const [webglAvailable] = useState<boolean>(() => getCachedWebGLSupport());
  const [hydration, setHydration] = useState<{
    tintKey: string;
    epoch: number;
    hydratedEpoch: number;
  }>(() => ({
    tintKey,
    epoch: 0,
    hydratedEpoch: defer && webglAvailable ? -1 : 0,
  }));
  if (hydration.tintKey !== tintKey) {
    const nextEpoch = hydration.epoch + 1;
    setHydration({
      tintKey,
      epoch: nextEpoch,
      hydratedEpoch: defer && webglAvailable ? -1 : nextEpoch,
    });
  }
  const webglMounted =
    !defer ||
    (hydration.tintKey === tintKey && hydration.hydratedEpoch === hydration.epoch);
  useEffect(() => {
    if (
      !webglAvailable ||
      !defer ||
      hydration.tintKey !== tintKey ||
      hydration.hydratedEpoch === hydration.epoch
    ) {
      return;
    }
    const targetEpoch = hydration.epoch;
    let frame: number | null = null;
    let timer: number | null = null;
    const scheduleMount = () => {
      timer = window.setTimeout(
        () => {
          timer = null;
          setHydration((prev) =>
            prev.epoch === targetEpoch ? { ...prev, hydratedEpoch: targetEpoch } : prev,
          );
        },
        Math.max(0, mountDelayMs),
      );
    };
    if (typeof window.requestAnimationFrame === "function") {
      frame = window.requestAnimationFrame(() => {
        frame = null;
        scheduleMount();
      });
    } else {
      scheduleMount();
    }
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [
    webglAvailable,
    defer,
    hydration.tintKey,
    hydration.epoch,
    hydration.hydratedEpoch,
    tintKey,
    mountDelayMs,
  ]);
  // visi-react@0.2.0 evaluates `colours` once inside createVisi(), so a tint
  // change must recreate the controller (and the keyed <Visi> canvas).
  const visi = useMemo<VisiStore | null>(() => {
    if (!webglAvailable || !webglMounted) return null;
    try {
      return createVisi({
        figure,
        ballWhileWorking: false,
        followPointer,
        ...(normalizedTint ? { colours: { tint: normalizedTint } } : {}),
      });
    } catch {
      return null;
    }
    // `figure` is intentionally read at creation time; later figure changes use character().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webglAvailable, webglMounted, normalizedTint]);
  const [controllerFailed, setControllerFailed] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const previousRef = useRef<PersonaControllerSnapshot | null>(null);
  const lastAccentKeyRef = useRef<string | null>(null);
  const lastTalkNonceRef = useRef<number>(talkNonce);

  useEffect(() => {
    if (!visi || controllerFailed) return;
    // Hold the exact mounted canvas in this effect closure. Cleanup runs on
    // unmount and before a tint-keyed remount, releasing WebGL explicitly
    // because visi-react@0.2.0's destroy() omits WEBGL_lose_context.
    const canvas = containerRef.current?.querySelector("canvas") ?? null;
    return () => {
      // React 19 StrictMode runs effect cleanups and re-runs effects on the
      // same connected <canvas> element; only force-lose the WebGL context
      // once React has actually detached the canvas from the DOM.
      if (!canvas || canvas.isConnected) return;
      try {
        const gl = canvas.getContext("webgl");
        gl?.getExtension("WEBGL_lose_context")?.loseContext();
      } catch {
        // Context teardown is best-effort and never fatal.
      }
    };
  }, [visi, controllerFailed]);

  useEffect(() => {
    previousRef.current = null;
    lastAccentKeyRef.current = null;
    lastTalkNonceRef.current = talkNonce;
    setControllerFailed(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visi]);

  useEffect(() => {
    if (!visi || controllerFailed) return;
    const previous = previousRef.current;
    const first = previous === null;
    try {
      if (first || previous.figure !== figure) {
        visi.character({ figure });
      }
      if (first || previous.feeling !== feeling) {
        visi.feel(feeling, { over: 0.45, settleMotion: true });
      }
      if (first || previous.activity !== activity) {
        applyActivity(visi, activity);
      }
      if (accent !== null && canTriggerAccent(activity, accent)) {
        const accentKey = `${activity}:${accent}`;
        if (lastAccentKeyRef.current !== accentKey) {
          visi.accent(accent);
          lastAccentKeyRef.current = accentKey;
        }
      } else {
        lastAccentKeyRef.current = null;
      }
    } catch {
      setControllerFailed(true);
      return;
    }
    previousRef.current = { figure, feeling, activity, accent };
  }, [visi, controllerFailed, figure, feeling, activity, accent]);

  useEffect(() => {
    if (!visi || controllerFailed) return;
    try {
      if (
        activity === "speaking" &&
        typeof voiceLevel === "number" &&
        Number.isFinite(voiceLevel)
      ) {
        visi.voice(Math.min(1, Math.max(0, voiceLevel)));
      } else {
        visi.voice(null);
      }
    } catch {
      setControllerFailed(true);
    }
  }, [visi, controllerFailed, activity, voiceLevel]);

  useEffect(() => {
    if (talkNonce === lastTalkNonceRef.current) return;
    lastTalkNonceRef.current = talkNonce;
    if (!visi || controllerFailed || talkNonce <= 0) return;
    if (activity !== "speaking") return;
    const pick = TALK_ACCENT_POOL[(talkNonce - 1) % TALK_ACCENT_POOL.length] ?? "up-nod";
    try {
      visi.accent(pick);
      lastAccentKeyRef.current = `${activity}:${pick}`;
    } catch {
      setControllerFailed(true);
    }
  }, [visi, controllerFailed, talkNonce, activity]);

  const accessibleLabel =
    label ??
    `${PERSONA_FIGURE_LABELS[figure]} persona — feeling ${feeling}, activity ${activity}`;

  const fallback = (
    <PersonaFrame
      testId={testId}
      figure={figure}
      feeling={feeling}
      activity={activity}
      tint={normalizedTint}
      renderer="fallback"
      hydrated={!webglAvailable}
      stageMode={resolvedStageMode}
      className={className}
      sx={sx}
    >
      <FallbackPortrait
        figure={figure}
        feeling={feeling}
        framing={framing}
        label={accessibleLabel}
        tint={normalizedTint}
      />
    </PersonaFrame>
  );

  if (!visi || controllerFailed) {
    return fallback;
  }

  return (
    <PersonaErrorBoundary fallback={fallback}>
      <PersonaFrame
        testId={testId}
        figure={figure}
        feeling={feeling}
        activity={activity}
        tint={normalizedTint}
        renderer="webgl"
        hydrated
        stageMode={resolvedStageMode}
        className={className}
        sx={sx}
      >
        <Box
          ref={containerRef}
          sx={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
          }}
        >
          <Visi
            key={normalizedTint ?? "default"}
            visi={visi}
            framing={framing}
            target={target}
            label={accessibleLabel}
            style={{ width: "100%", height: "100%", display: "block" }}
          />
        </Box>
      </PersonaFrame>
    </PersonaErrorBoundary>
  );
}
