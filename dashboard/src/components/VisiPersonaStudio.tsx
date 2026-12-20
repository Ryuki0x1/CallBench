import { useState } from "react";
import { Box, Typography, type Theme } from "@mui/material";
import GraphicEqRoundedIcon from "@mui/icons-material/GraphicEqRounded";
import ArrowBackRoundedIcon from "@mui/icons-material/ArrowBackRounded";
import type { Activity, FeelingName, FigureName } from "visi-react";
import { AgentPersona } from "@/components/AgentPersona";
import {
  CharacterAuraTile,
  TactileButton,
  TactileSegmentedControl,
} from "@/components/ui";
import {
  PERSONA_ACTIVITY_LABELS,
  PERSONA_ACTIVITY_OPTIONS,
  PERSONA_FEELING_LABELS,
  PERSONA_FEELING_OPTIONS,
  PERSONA_FIGURE_LABELS,
  PERSONA_FIGURE_OPTIONS,
  PERSONA_TINT_SWATCHES,
  type PersonaExpression,
} from "@/lib/persona";
import { FONT_MONO } from "@/theme/themePrimitives";

export interface VisiPersonaStudioProps {
  figure: FigureName;
  tint: string | null;
  /** Verdict-driven expression derived only from saved gate state. */
  expression: PersonaExpression;
  onFigureChange: (figure: FigureName) => void;
  onTintChange: (tint: string | null) => void;
  onBackToComparison?: () => void;
}

type StudioMode = "sync" | "preview";

function slugify(label: string): string {
  return label.toLowerCase().replace(/\s+/g, "-");
}

function pillControlSx(selected: boolean) {
  return (theme: Theme) => ({
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: 0.5,
    minHeight: 30,
    px: 1.25,
    py: 0.5,
    borderRadius: "999px",
    cursor: "pointer",
    fontFamily: "inherit",
    fontSize: "0.75rem",
    fontWeight: 600,
    lineHeight: 1.2,
    color: selected
      ? "var(--cb-palette-primary-dark, #9A2B0C)"
      : "var(--cb-palette-text-primary, #201E1B)",
    border: `1px solid ${selected ? "rgba(203, 60, 18, 0.65)" : "var(--cb-palette-divider)"}`,
    backgroundColor: selected
      ? "var(--cb-palette-primary-bg, #FDECE5)"
      : "var(--cb-palette-surfaceSubtle-main)",
    boxShadow: "none",
    transition:
      "border-color 140ms ease, background-color 140ms ease, color 140ms ease",
    "&:hover": {
      borderColor: selected ? "#CB3C12" : "rgba(203, 60, 18, 0.55)",
    },
    "&:focus-visible": {
      outline: "2px solid var(--cb-palette-focusRing-main, #C2350E)",
      outlineOffset: 2,
    },
    "@media (prefers-reduced-motion: reduce)": { transition: "none" },
    ...theme.applyStyles("dark", {
      color: selected ? "#FFF4EC" : "#F7F5F0",
      backgroundColor: selected ? "rgba(217, 72, 26, 0.22)" : "#141417",
      borderColor: selected ? "rgba(255, 184, 140, 0.65)" : "#242428",
      boxShadow: "none",
    }),
  });
}

export function VisiPersonaStudio({
  figure,
  tint,
  expression,
  onFigureChange,
  onTintChange,
  onBackToComparison,
}: VisiPersonaStudioProps) {
  const [mode, setMode] = useState<StudioMode>("sync");
  const [previewFeeling, setPreviewFeeling] = useState<FeelingName>(expression.feeling);
  const [previewActivity, setPreviewActivity] = useState<Activity>(expression.activity);
  const [talkNonce, setTalkNonce] = useState(0);

  const activeTint = tint ? tint.toUpperCase() : null;
  const inPreview = mode === "preview";
  const effectiveExpression: PersonaExpression = inPreview
    ? { feeling: previewFeeling, activity: previewActivity, accent: null }
    : expression;
  const activeFeeling = effectiveExpression.feeling;
  const activeActivity = effectiveExpression.activity;

  const enterPreviewWithFeeling = (feeling: FeelingName) => {
    if (!inPreview) {
      setPreviewActivity(expression.activity);
      setMode("preview");
    }
    setPreviewFeeling(feeling);
  };

  const enterPreviewWithActivity = (activity: Activity) => {
    if (!inPreview) {
      setPreviewFeeling(expression.feeling);
      setMode("preview");
    }
    setPreviewActivity(activity);
  };

  const enterPreview = () => {
    if (!inPreview) {
      setPreviewFeeling(expression.feeling);
      setPreviewActivity(expression.activity);
      setMode("preview");
    }
  };

  const handleTalk = () => {
    if (!inPreview) {
      setPreviewFeeling(expression.feeling);
      setMode("preview");
    }
    setPreviewActivity("speaking");
    setTalkNonce((current) => current + 1);
  };

  const returnToVerdictSync = () => {
    setMode("sync");
    setTalkNonce(0);
  };

  const handleModeChange = (next: StudioMode) => {
    if (next === "preview") enterPreview();
    else returnToVerdictSync();
  };

  const feelingReadout = `${PERSONA_FEELING_LABELS[activeFeeling]} · ${PERSONA_ACTIVITY_LABELS[activeActivity]}`;
  const figureLabel = PERSONA_FIGURE_LABELS[figure];

  return (
    <Box
      data-testid="visi-persona-studio"
      sx={(theme) => ({
        display: "grid",
        gridTemplateColumns: { xs: "minmax(0, 1fr)", md: "360px minmax(0, 1fr)" },
        minWidth: 0,
        borderRadius: "18px",
        border: "1px solid var(--cb-palette-divider)",
        overflow: "hidden",
        backgroundColor: "var(--cb-palette-background-paper)",
        color: "var(--cb-palette-text-primary)",
        boxShadow:
          "0 8px 24px -12px rgba(32, 30, 27, 0.10), inset 0 1px 0 rgba(255, 255, 255, 0.9)",
        ...theme.applyStyles("dark", {
          boxShadow:
            "0 10px 30px -14px rgba(0, 0, 0, 0.8), inset 0 1px 0 rgba(255, 255, 255, 0.06)",
        }),
      })}
    >
      {/* Left control rail */}
      <Box
        data-testid="studio-control-rail"
        sx={(theme) => ({
          display: "flex",
          flexDirection: "column",
          gap: 2.25,
          p: { xs: 2, md: 2.5 },
          minWidth: 0,
          backgroundColor: "var(--cb-palette-background-paper)",
          borderRight: { xs: "none", md: "1px solid var(--cb-palette-divider)" },
          borderBottom: { xs: "1px solid var(--cb-palette-divider)", md: "none" },
          ...theme.applyStyles("dark", {
            backgroundColor: "#0D0D0F",
          }),
        })}
      >
        <Box sx={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 1.5 }}>
          <Box sx={{ minWidth: 0 }}>
            <Typography
              component="h1"
              sx={{
                color: "var(--cb-palette-text-primary)",
                fontSize: "1.35rem",
                fontWeight: 700,
                letterSpacing: "0.14em",
                lineHeight: 1.1,
              }}
            >
              VISI LAB
            </Typography>
            <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.5 }}>
              Agent Persona Lab · expression mirrors saved verdicts in Verdict Sync
            </Typography>
          </Box>
          {onBackToComparison ? (
            <TactileButton
              tone="neutral"
              size="sm"
              startIcon={<ArrowBackRoundedIcon aria-hidden="true" sx={{ fontSize: 15 }} />}
              onClick={onBackToComparison}
              sx={{ flexShrink: 0, minHeight: 30, px: 1.25, fontSize: "0.6875rem" }}
            >
              Comparison
            </TactileButton>
          ) : null}
        </Box>

        <Box sx={{ display: "grid", gap: 1, minWidth: 0 }}>
          <TactileSegmentedControl<StudioMode>
            ariaLabel="Persona expression mode"
            testId="studio-mode-toggle"
            fullWidth
            size="sm"
            value={mode}
            onChange={handleModeChange}
            options={[
              { value: "sync", label: "Verdict Sync", testId: "studio-mode-sync" },
              { value: "preview", label: "Lab Preview", testId: "studio-mode-preview" },
            ]}
          />
          {inPreview ? (
            <Box
              role="status"
              data-testid="studio-preview-status"
              sx={(theme) => ({
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 1,
                px: 1.25,
                py: 1,
                borderRadius: "12px",
                border: "1px solid rgba(203, 60, 18, 0.45)",
                backgroundColor: "rgba(203, 60, 18, 0.08)",
                color: "var(--cb-palette-text-primary)",
                fontSize: "0.75rem",
                ...theme.applyStyles("dark", {
                  backgroundColor: "rgba(217, 72, 26, 0.16)",
                  borderColor: "rgba(255, 184, 140, 0.45)",
                }),
              })}
            >
              <span>Previewing expression — saved verdicts unchanged</span>
              <TactileButton
                tone="neutral"
                size="sm"
                data-testid="studio-return-sync"
                onClick={returnToVerdictSync}
                sx={{ minHeight: 26, px: 1, fontSize: "0.6875rem" }}
              >
                Return to Verdict Sync
              </TactileButton>
            </Box>
          ) : (
            <Typography variant="caption" color="text.secondary">
              Verdict Sync active — expression follows saved evaluator outcomes.
            </Typography>
          )}
        </Box>

        <Box component="section" aria-label="Character picker" sx={{ display: "grid", gap: 1 }}>
          <Typography
            variant="overline"
            color="text.secondary"
            sx={{ fontSize: "0.625rem", letterSpacing: "0.12em", fontWeight: 700 }}
          >
            CHARACTER
          </Typography>
          <Box
            data-testid="studio-figure-picker"
            sx={{
              display: "grid",
              gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
              gap: 1,
            }}
          >
            {PERSONA_FIGURE_OPTIONS.map((option) => (
              <CharacterAuraTile
                key={option.figure}
                figure={option.figure}
                label={option.label}
                selected={option.figure === figure}
                tint={tint}
                onClick={() => onFigureChange(option.figure)}
                testId={`studio-figure-${option.figure}`}
                ariaLabel={`${option.label} figure`}
              />
            ))}
          </Box>
        </Box>

        <Box component="section" aria-label="Feeling picker" sx={{ display: "grid", gap: 1 }}>
          <Typography
            variant="overline"
            color="text.secondary"
            sx={{ fontSize: "0.625rem", letterSpacing: "0.12em", fontWeight: 700 }}
          >
            FEELING
          </Typography>
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
            {PERSONA_FEELING_OPTIONS.map((option) => {
              const selected = activeFeeling === option.feeling;
              return (
                <Box
                  key={option.feeling}
                  component="button"
                  type="button"
                  data-testid={`studio-feeling-${option.feeling}`}
                  aria-pressed={selected}
                  onClick={() => enterPreviewWithFeeling(option.feeling)}
                  sx={pillControlSx(selected)}
                >
                  <Box
                    component="span"
                    aria-hidden="true"
                    sx={{
                      display: "inline-block",
                      width: 8,
                      height: 8,
                      borderRadius: "50%",
                      flexShrink: 0,
                      backgroundColor: option.dotColor,
                      boxShadow: `0 0 7px ${option.dotColor}`,
                    }}
                  />
                  {option.label}
                </Box>
              );
            })}
          </Box>
        </Box>

        <Box component="section" aria-label="Activity picker" sx={{ display: "grid", gap: 1 }}>
          <Typography
            variant="overline"
            color="text.secondary"
            sx={{ fontSize: "0.625rem", letterSpacing: "0.12em", fontWeight: 700 }}
          >
            ACTIVITY
          </Typography>
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
            {PERSONA_ACTIVITY_OPTIONS.map((option) => {
              const selected = activeActivity === option.activity;
              return (
                <Box
                  key={option.activity}
                  component="button"
                  type="button"
                  data-testid={`studio-activity-${option.activity}`}
                  aria-pressed={selected}
                  onClick={() => enterPreviewWithActivity(option.activity)}
                  sx={[pillControlSx(selected), { minWidth: 54 }]}
                >
                  {option.label}
                </Box>
              );
            })}
          </Box>
        </Box>

        <Box component="section" aria-label="Colour picker" sx={{ display: "grid", gap: 1 }}>
          <Typography
            variant="overline"
            color="text.secondary"
            sx={{ fontSize: "0.625rem", letterSpacing: "0.12em", fontWeight: 700 }}
          >
            COLOUR
          </Typography>
          <Box
            data-testid="studio-tint-swatches"
            sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}
          >
            {PERSONA_TINT_SWATCHES.map((swatch) => {
              const selected = activeTint === swatch.hex.toUpperCase();
              return (
                <Box
                  key={swatch.hex}
                  component="button"
                  type="button"
                  data-testid={`studio-tint-${slugify(swatch.label)}`}
                  aria-label={`${swatch.label} tint`}
                  aria-pressed={selected}
                  title={`${swatch.label} (${swatch.hex})`}
                  onClick={() => onTintChange(swatch.hex)}
                  sx={(theme) => ({
                    width: 28,
                    height: 28,
                    p: 0,
                    cursor: "pointer",
                    borderRadius: "50%",
                    background: `radial-gradient(circle at 34% 26%, rgba(255, 255, 255, 0.72) 0%, rgba(255, 255, 255, 0) 42%), ${swatch.hex}`,
                    border: selected ? "2px solid #FFFFFF" : "1px solid rgba(32, 30, 27, 0.18)",
                    boxShadow: selected
                      ? "0 0 0 2px #CB3C12"
                      : "inset 0 1px 1px rgba(255, 255, 255, 0.45), inset 0 -2px 3px rgba(0, 0, 0, 0.18)",
                    transition: "transform 140ms ease, box-shadow 160ms ease",
                    "&:hover": { transform: "scale(1.08)" },
                    "&:focus-visible": {
                      outline: "2px solid var(--cb-palette-focusRing-main, #C2350E)",
                      outlineOffset: 2,
                    },
                    "@media (prefers-reduced-motion: reduce)": {
                      transition: "none",
                      "&:hover": { transform: "none" },
                    },
                    ...theme.applyStyles("dark", {
                      border: selected
                        ? "2px solid #FFFFFF"
                        : "1px solid rgba(255, 255, 255, 0.24)",
                      ...(selected && {
                        boxShadow: "0 0 0 2px #FFB88C",
                      }),
                    }),
                  })}
                />
              );
            })}
            <TactileButton
              tone="subtle"
              active={activeTint === null}
              size="sm"
              pill
              data-testid="studio-tint-default"
              aria-pressed={activeTint === null}
              onClick={() => onTintChange(null)}
              sx={{ minHeight: 28, px: 1.5, fontSize: "0.6875rem" }}
            >
              Default
            </TactileButton>
          </Box>
          <Typography variant="caption" color="text.secondary" sx={{ fontFamily: FONT_MONO }}>
            Tint: {activeTint ?? "Default palette"}
          </Typography>
        </Box>

        <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1, mt: 0.5 }}>
          <TactileButton
            tone="violet"
            glow
            size="md"
            pill
            startIcon={<GraphicEqRoundedIcon aria-hidden="true" sx={{ fontSize: 17 }} />}
            data-testid="studio-talk"
            onClick={handleTalk}
            sx={{ minHeight: 36, px: 2 }}
          >
            Talk
          </TactileButton>
        </Box>
      </Box>

      {/* Right hero stage — warm porcelain in light mode, near-black OLED in dark mode */}
      <Box
        data-testid="studio-stage"
        sx={(theme) => ({
          position: "relative",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 2,
          minWidth: 0,
          minHeight: { xs: 380, md: 540 },
          p: { xs: 2, md: 3 },
          overflow: "hidden",
          backgroundColor: "#ECE6DA",
          backgroundImage:
            "radial-gradient(circle at 50% 44%, rgba(255, 255, 255, 0.45) 0%, rgba(255, 255, 255, 0) 56%)",
          color: "#201E1B",
          "--cb-palette-focusRing-main": "#C2350E",
          "--cb-palette-focusRing-bg": "#FDECE5",
          ...theme.applyStyles("dark", {
            backgroundColor: "#050506",
            backgroundImage:
              "radial-gradient(circle at 50% 44%, rgba(255, 255, 255, 0.055) 0%, rgba(255, 255, 255, 0) 56%)",
            color: "#F7F5F0",
            "--cb-palette-focusRing-main": "#FFB88C",
            "--cb-palette-focusRing-bg": "#2A1912",
          }),
        })}
      >
        <Box
          sx={{
            position: "relative",
            zIndex: 1,
            width: "100%",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 2,
            minWidth: 0,
          }}
        >
          <Box
            sx={{
              position: "relative",
              width: "100%",
              maxWidth: 460,
              display: "flex",
              justifyContent: "center",
            }}
          >
            <Box
              sx={{
                position: "relative",
                zIndex: 1,
                borderRadius: "24px",
                overflow: "hidden",
              }}
            >
              <AgentPersona
                testId="studio-persona"
                figure={figure}
                feeling={activeFeeling}
                activity={activeActivity}
                accent={effectiveExpression.accent}
                tint={tint}
                framing="bust"
                followPointer
                target={null}
                talkNonce={inPreview ? talkNonce : 0}
                label={`${figureLabel} persona — ${feelingReadout}`}
                sx={{
                  width: { xs: 230, md: 320 },
                  height: { xs: 230, md: 320 },
                  border: "none",
                  backgroundColor: "transparent",
                }}
              />
            </Box>
          </Box>
          <Box sx={{ display: "grid", gap: 0.5, justifyItems: "center", textAlign: "center" }}>
            <Typography
              component="h2"
              data-testid="studio-nameplate"
              sx={{
                color: "inherit",
                fontSize: { xs: "1.4rem", md: "1.85rem" },
                fontWeight: 700,
                letterSpacing: "0.01em",
                lineHeight: 1.15,
              }}
            >
              {figureLabel}
            </Typography>
            <Typography
              data-testid="studio-readout"
              sx={{
                color: "var(--cb-palette-text-secondary)",
                fontSize: "0.875rem",
                fontFamily: FONT_MONO,
              }}
            >
              {feelingReadout}
            </Typography>
            <Typography variant="caption" data-testid="studio-caption" sx={{ color: "var(--cb-palette-text-secondary)" }}>
              {inPreview ? "Lab Preview" : "Verdict Sync"} ·{" "}
              {inPreview ? "preview only — saved verdicts unchanged" : "Reflects saved verdicts only"}
            </Typography>
          </Box>
        </Box>
      </Box>
    </Box>
  );
}
