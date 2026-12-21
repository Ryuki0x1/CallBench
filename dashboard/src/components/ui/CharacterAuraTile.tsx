import { useId } from "react";
import type { FigureName } from "visi-react";
import { Box } from "@mui/material";
import { TactileButton } from "./TactileButton";

const colors: Record<FigureName, string> = {
  keeper: "#508cff",
  visitor: "#12d3ed",
  sprout: "#ff8051",
  sentinel: "#ae52ff",
  lantern: "#ffb520",
  flame: "#fa3550",
  warden: "#12cd92",
};
export interface CharacterAuraTileProps {
  figure: FigureName;
  label: string;
  selected?: boolean;
  tint?: string | null;
  onClick?: () => void;
  testId?: string;
  ariaLabel?: string;
  disabled?: boolean;
  size?: "sm" | "md";
  surface?: "theme" | "dark";
}
export function CharacterAuraTile({
  figure,
  label,
  selected = false,
  tint,
  onClick,
  testId,
  ariaLabel,
  disabled,
  size = "md",
  surface = "theme",
}: CharacterAuraTileProps) {
  const id = useId();
  const color = tint || colors[figure];
  const forceDark = surface === "dark";
  return (
    <TactileButton
      tone="neutral"
      size={size}
      pill={false}
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-pressed={selected}
      data-testid={testId}
      sx={(theme) => ({
        flexDirection: "column",
        gap: 0,
        p: size === "sm" ? "4px" : "6px",
        minHeight: size === "sm" ? 52 : 64,
        fontSize: size === "sm" ? 10 : 11,
        lineHeight: 1.25,
        borderRadius: "12px",
        ...(forceDark && {
          "&:focus-visible, &.Mui-focusVisible": {
            outline: "2px solid #FFB88C",
            outlineOffset: "2px",
          },
        }),
        ...(forceDark &&
          !selected && {
            "&&": {
              background: "linear-gradient(180deg, #151518 0%, #0E0E10 100%)",
              borderColor: "#242428",
              color: "#F7F5F0",
              boxShadow:
                "inset 0 1px 0 rgba(255,255,255,0.06), inset 0 -2px 0 rgba(0,0,0,0.5)",
            },
          }),
        ...(selected && {
          "&&": forceDark
            ? {
                background: "linear-gradient(180deg, #1E130D 0%, #140D09 100%)",
                borderColor: "#FFB88C",
                color: "#F7F5F0",
                boxShadow:
                  "inset 0 1px 0 rgba(255,255,255,0.08), 0 0 0 1px rgba(255, 184, 140, 0.24)",
              }
            : {
                background: "linear-gradient(180deg, #FFF5EE 0%, #FDE4D6 100%)",
                borderColor: "#CB3C12",
                color: "#7C2008",
                boxShadow:
                  "inset 0 1px 0 rgba(255,255,255,0.8), 0 0 0 1px rgba(203, 60, 18, 0.2)",
                ...theme.applyStyles("dark", {
                  background: "linear-gradient(180deg, #1E130D 0%, #140D09 100%)",
                  borderColor: "#FFB88C",
                  color: "#F7F5F0",
                  boxShadow:
                    "inset 0 1px 0 rgba(255,255,255,0.08), 0 0 0 1px rgba(255, 184, 140, 0.24)",
                }),
              },
        }),
      })}
    >
      <Box
        aria-hidden="true"
        sx={{
          position: "relative",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: size === "sm" ? 34 : 42,
          height: size === "sm" ? 34 : 42,
          borderRadius: "50%",
          background: "transparent",
        }}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 48 48"
          height={size === "sm" ? 30 : 38}
        >
          <defs>
            <radialGradient id={id} cx=".42" cy=".28" r=".75">
              <stop stopColor="#ffffff" />
              <stop
                offset=".48"
                stopColor={figure === "sprout" && !tint ? "#ff548b" : color}
              />
              <stop offset="1" stopColor={color} />
            </radialGradient>
            <linearGradient id={id + "b"} x2="0" y2="1">
              <stop stopColor={color} />
              <stop offset="1" stopColor={color} stopOpacity="0" />
            </linearGradient>
          </defs>
          {figure === "sentinel" ? (
            <>
              <rect x="10" y="25" width="28" height="20" rx="7" fill={"url(#" + id + "b)"} />
              <rect x="13" y="8" width="22" height="20" rx="5" fill={"url(#" + id + ")"} />
            </>
          ) : figure === "warden" ? (
            <>
              <path d="M11 45V35a13 8 0 0 1 26 0v10Z" fill={"url(#" + id + "b)"} />
              <path d="M13 28V19a11 11 0 0 1 22 0v9Z" fill={"url(#" + id + ")"} />
            </>
          ) : figure === "lantern" ? (
            <>
              <path d="M16 46C17 32 20 26 24 26C28 26 31 32 32 46Z" fill={"url(#" + id + "b)"} />
              <ellipse cx="24" cy="15" rx="9.5" ry="11.5" fill={"url(#" + id + ")"} />
            </>
          ) : figure === "flame" ? (
            <>
              <path d="M16 46C17 34 20 28 24 28C28 28 31 34 32 46Z" fill={"url(#" + id + "b)"} />
              <path
                d="M24 3C28 11 35 15 35 22C35 28 30 32 24 32C18 32 13 28 13 22C13 15 20 11 24 3Z"
                fill={"url(#" + id + ")"}
              />
            </>
          ) : figure === "visitor" ? (
            <>
              <path d="M12 46Q14 24 24 24T36 46Z" fill={"url(#" + id + "b)"} />
              <rect x="13" y="6" width="22" height="21" rx="10" fill={"url(#" + id + ")"} />
              <ellipse
                cx="24"
                cy="16"
                rx="17"
                ry="4"
                transform="rotate(-12 24 16)"
                stroke="#bffaff"
                fill="none"
              />
            </>
          ) : (
            <>
              <path d="M12 46Q14 21 24 21T36 46Z" fill={"url(#" + id + "b)"} />
              <circle cx="24" cy="15" r="11" fill={"url(#" + id + ")"} />
            </>
          )}
          <path
            d="M18 16h3m6 0h3"
            stroke="white"
            strokeWidth="3"
            strokeLinecap="round"
          />
        </svg>
      </Box>
      <Box
        component="span"
        sx={{
          maxWidth: "100%",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          fontWeight: 600,
        }}
      >
        {label}
      </Box>
    </TactileButton>
  );
}
