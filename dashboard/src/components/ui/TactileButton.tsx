import { type ComponentPropsWithRef, type ReactNode } from "react";
import { Box, ButtonBase, type SxProps, type Theme } from "@mui/material";

export interface TactileButtonProps extends ComponentPropsWithRef<"button"> {
  tone?: "violet" | "accent" | "neutral" | "subtle" | "ghost";
  size?: "sm" | "md" | "lg";
  pill?: boolean;
  active?: boolean;
  glow?: boolean;
  fullWidth?: boolean;
  startIcon?: ReactNode;
  endIcon?: ReactNode;
  sx?: SxProps<Theme>;
}

const ACCENT_FILL = "linear-gradient(180deg, #BC320C 0%, #AA2B0A 62%, #922307 100%)";

const ACCENT_REST_SHADOW =
  "inset 0 1px 0 rgba(255, 255, 255, 0.24), inset 0 -2px 0 rgba(88, 22, 6, 0.46), 0 1px 2px rgba(32, 30, 27, 0.18), 0 4px 10px -3px rgba(154, 43, 12, 0.28)";
const ACCENT_HOVER_SHADOW =
  "inset 0 1px 0 rgba(255, 255, 255, 0.3), inset 0 -2px 0 rgba(88, 22, 6, 0.5), 0 2px 4px rgba(32, 30, 27, 0.2), 0 6px 14px -4px rgba(154, 43, 12, 0.36)";
const ACCENT_ACTIVE_SHADOW =
  "inset 0 2px 4px rgba(74, 18, 4, 0.5), inset 0 -1px 0 rgba(255, 255, 255, 0.14), 0 1px 2px rgba(32, 30, 27, 0.22)";

export function TactileButton({
  tone = "accent",
  size = "md",
  pill,
  active,
  glow,
  fullWidth,
  startIcon,
  endIcon,
  sx = [],
  children,
  type = "button",
  ...props
}: TactileButtonProps) {
  const accent = tone === "accent" || tone === "violet" || (tone === "subtle" && active);
  const ghost = tone === "ghost";
  const subtle = tone === "subtle";
  return (
    <ButtonBase
      disableRipple
      type={type}
      {...props}
      sx={[
        (theme: Theme) => ({
          position: "relative",
          overflow: "hidden",
          flexShrink: 0,
          gap: 0.8,
          width: fullWidth ? "100%" : undefined,
          minHeight: { sm: 30, md: 38, lg: 46 }[size],
          px: { sm: 1.25, md: 2, lg: 2.75 }[size],
          fontFamily: "inherit",
          fontWeight: 600,
          fontSize: size === "sm" ? 12 : size === "md" ? 14 : 16,
          lineHeight: 1.3,
          borderRadius: pill ? "999px" : size === "sm" ? "10px" : "12px",
          color: accent ? "#FFFFFF" : "var(--cb-palette-text-primary, #201E1B)",
          background: accent
            ? ACCENT_FILL
            : ghost
              ? "transparent"
              : subtle
                ? "var(--cb-palette-surfaceSubtle-main, #F0ECE3)"
                : "linear-gradient(180deg, #FFFFFF 0%, #F4F0E8 100%)",
          border: ghost
            ? "1px solid transparent"
            : accent
              ? glow
                ? "1px solid rgba(255, 184, 140, 0.65)"
                : "1px solid rgba(255, 184, 140, 0.42)"
              : "1px solid var(--cb-palette-divider, #DDD6C9)",
          boxShadow: ghost
            ? "none"
            : accent
              ? ACCENT_REST_SHADOW
              : subtle
                ? "inset 0 1px 2px rgba(32, 30, 27, 0.08)"
                : "inset 0 1px 0 rgba(255, 255, 255, 0.9), inset 0 -2px 0 rgba(32, 30, 27, 0.10), 0 1px 2px rgba(32, 30, 27, 0.08), 0 2px 6px -2px rgba(32, 30, 27, 0.12)",
          transition:
            "transform 150ms cubic-bezier(0.23, 1, 0.32, 1), box-shadow 150ms ease, border-color 150ms ease, background-color 150ms ease",
          ...theme.applyStyles("dark", {
            ...(accent || ghost
              ? {}
              : subtle
                ? {
                    backgroundColor: "#141417",
                    borderColor: "#242428",
                    boxShadow: "inset 0 1px 2px rgba(0, 0, 0, 0.5)",
                  }
                : {
                    background: "linear-gradient(180deg, #161619 0%, #101012 100%)",
                    borderColor: "#252529",
                    boxShadow:
                      "inset 0 1px 0 rgba(255, 255, 255, 0.06), inset 0 -2px 0 rgba(0, 0, 0, 0.5), 0 1px 2px rgba(0, 0, 0, 0.45)",
                  }),
          }),
          "&::before": accent
            ? {
                content: '""',
                position: "absolute",
                inset: 0,
                zIndex: 0,
                pointerEvents: "none",
                background:
                  "linear-gradient(110deg, transparent 32%, rgba(255, 255, 255, 0.12), transparent 68%)",
                transform: "translateX(-100%)",
              }
            : undefined,
          "@media (hover: hover)": {
            "&:hover:not(:disabled)": {
              borderColor: ghost
                ? "transparent"
                : accent
                  ? "rgba(255, 184, 140, 0.72)"
                  : "rgba(203, 60, 18, 0.5)",
              backgroundColor: ghost ? "rgba(203, 60, 18, 0.1)" : undefined,
              ...(ghost
                ? {}
                : accent
                  ? { boxShadow: ACCENT_HOVER_SHADOW }
                  : undefined),
            },
          },
          "@media (hover: hover) and (prefers-reduced-motion: no-preference)": {
            "&:hover:not(:disabled)": {
              transform: "translateY(-0.5px)",
              "&::before": {
                transform: "translateX(100%)",
                transition: "transform 540ms ease",
              },
            },
          },
          "&&:active:not(:disabled)": {
            boxShadow: ghost
              ? "none"
              : accent
                ? ACCENT_ACTIVE_SHADOW
                : "inset 0 2px 4px rgba(32, 30, 27, 0.22), inset 0 -1px 0 rgba(255, 255, 255, 0.12)",
          },
          "@media (prefers-reduced-motion: no-preference)": {
            "&&:active:not(:disabled)": {
              transform: "translateY(1px) scale(0.985)",
            },
          },
          "&:focus-visible, &.Mui-focusVisible": {
            outline: "2px solid var(--cb-palette-focusRing-main, #C2350E)",
            outlineOffset: "2px",
            zIndex: 1,
          },
          "&:disabled, &.Mui-disabled": {
            opacity: 0.48,
            filter: "saturate(0.35)",
            boxShadow: "none",
            cursor: "not-allowed",
            transform: "none",
          },
          "@media (prefers-reduced-motion: reduce)": {
            transition: "none",
            "&::before": { display: "none" },
            "&&:hover, &&:active": { transform: "none" },
          },
        }),
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      <Box
        component="span"
        sx={{
          position: "relative",
          zIndex: 1,
          display: "inline-flex",
          flexDirection: "inherit",
          alignItems: "center",
          justifyContent: "center",
          gap: "inherit",
          width: "100%",
        }}
      >
        {startIcon}
        {children}
        {endIcon}
      </Box>
    </ButtonBase>
  );
}

export interface TactileSegmentedControlProps<T extends string> {
  options: ReadonlyArray<{
    value: T;
    label: ReactNode;
    icon?: ReactNode;
    testId?: string;
    disabled?: boolean;
    ariaLabel?: string;
  }>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  size?: "sm" | "md";
  fullWidth?: boolean;
  testId?: string;
  sx?: SxProps<Theme>;
}

export function TactileSegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = "sm",
  fullWidth,
  testId,
  sx = [],
}: TactileSegmentedControlProps<T>) {
  return (
    <Box
      role="group"
      aria-label={ariaLabel}
      data-testid={testId}
      sx={[
        (theme: Theme) => ({
          display: "inline-flex",
          alignItems: "center",
          width: fullWidth ? "100%" : undefined,
          p: "4px",
          gap: "3px",
          borderRadius: "999px",
          border: "1px solid var(--cb-palette-divider, #DDD6C9)",
          backgroundColor: "var(--cb-palette-surfaceSubtle-main, #F0ECE3)",
          boxShadow: "inset 0 1px 3px rgba(32, 30, 27, 0.08)",
          ...theme.applyStyles("dark", {
            backgroundColor: "#070708",
            borderColor: "#1F1F23",
            boxShadow: "inset 0 1px 4px rgba(0, 0, 0, 0.65)",
          }),
        }),
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      {options.map((option) => {
        const selected = value === option.value;
        return (
          <TactileButton
            key={option.value}
            size={size}
            tone={selected ? "accent" : "ghost"}
            pill
            aria-label={option.ariaLabel}
            aria-pressed={selected}
            data-testid={option.testId}
            disabled={option.disabled}
            startIcon={option.icon}
            onClick={() => onChange(option.value)}
            sx={{
              flex: 1,
              minHeight: size === "sm" ? 28 : 34,
              px: size === "sm" ? 1.25 : 1.75,
              fontSize: size === "sm" ? "0.75rem" : "0.8125rem",
            }}
          >
            {option.label}
          </TactileButton>
        );
      })}
    </Box>
  );
}
