import { useId } from "react";
import { Box, type SxProps, type Theme } from "@mui/material";

export interface LuminousStageBackdropProps {
  variant: "pedestal" | "waveform" | "ambient";
  accentColor?: string;
  voiceLevel?: number | null;
  active?: boolean;
  stageMode?: "dark" | "light";
  sx?: SxProps<Theme>;
}
export function LuminousStageBackdrop({
  variant,
  accentColor = "#CB3C12",
  voiceLevel,
  active,
  stageMode,
  sx = [],
}: LuminousStageBackdropProps) {
  const id = useId();
  const level =
    active && voiceLevel != null && Number.isFinite(voiceLevel)
      ? Math.max(0, Math.min(1, voiceLevel))
      : 0;
  return (
    <Box
      aria-hidden="true"
      sx={[
        ...(Array.isArray(sx) ? sx : [sx]),
        (theme: Theme) => ({
          position: "absolute",
          inset: 0,
          pointerEvents: "none",
          overflow: "hidden",
          color: accentColor,
          opacity: stageMode === "dark" ? 1 : 0.48,
          ...theme.applyStyles("dark", {
            opacity: stageMode === "light" ? 0.48 : 1,
          }),
          "& rect": {
            transformBox: "fill-box",
            transformOrigin: "center",
            transform: "scaleY(" + (1 + level * 1.4) + ")",
            transition: "transform 100ms linear",
          },
          "@media (prefers-reduced-motion: reduce)": {
            "& rect": { transition: "none", transform: "none" },
          },
        }),
      ]}
    >
      <svg
        width="100%"
        height="100%"
        viewBox="0 0 600 400"
        preserveAspectRatio="none"
        fill="currentColor"
      >
        <defs>
          <radialGradient id={id}>
            <stop stopColor="currentColor" stopOpacity=".42" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </radialGradient>
        </defs>
        {variant !== "waveform" ? (
          <ellipse
            cx="300"
            cy="210"
            rx="300"
            ry="225"
            fill={"url(#" + id + ")"}
          />
        ) : null}
        {variant === "pedestal" ? (
          <>
            <ellipse
              cx="300"
              cy="330"
              rx="230"
              ry="38"
              fill={"url(#" + id + ")"}
            />
            {[190, 157, 115].map((r, i) => (
              <ellipse
                key={r}
                cx="300"
                cy={331 - i * 4}
                rx={r}
                ry={r * 0.091}
                stroke="currentColor"
                strokeWidth={2}
                opacity={i === 2 ? 0.78 : 0.45 + i * 0.12}
                fill="none"
              />
            ))}
          </>
        ) : variant === "waveform" ? (
          <g>
            {[-1, 1].map((side) => (
              <g key={side}>
                {Array.from({ length: 23 }, (_, i) => {
                  const h =
                    5 +
                    60 *
                      Math.exp(-Math.abs(i - 11) * 0.27) *
                      (0.85 + 0.15 * Math.cos(i * 4));
                  return (
                    <rect
                      key={i}
                      x={298 + side * (95 + i * 7)}
                      y={200 - h / 2}
                      width="4"
                      height={h}
                      rx="2"
                      opacity={1 - Math.abs(i - 11) * 0.075}
                    />
                  );
                })}
              </g>
            ))}
          </g>
        ) : null}
      </svg>
    </Box>
  );
}
