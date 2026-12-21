import type { ThemeOptions } from "@mui/material/styles";

const focusVisible = {
  outline: "2px solid var(--cb-palette-focusRing-main, #C2350E)",
  outlineOffset: 2,
};

const accentBevel = {
  background: "linear-gradient(180deg, #BC320C 0%, #AA2B0A 62%, #922307 100%)",
  color: "#FFFFFF",
  border: "1px solid rgba(255, 184, 140, 0.42)",
  boxShadow:
    "inset 0 1px 0 rgba(255, 255, 255, 0.24), inset 0 -2px 0 rgba(88, 22, 6, 0.46), 0 1px 2px rgba(32, 30, 27, 0.18), 0 4px 10px -3px rgba(154, 43, 12, 0.28)",
};

const ACCENT_HOVER_SHADOW =
  "inset 0 1px 0 rgba(255, 255, 255, 0.3), inset 0 -2px 0 rgba(88, 22, 6, 0.5), 0 2px 4px rgba(32, 30, 27, 0.2), 0 6px 14px -4px rgba(154, 43, 12, 0.36)";

const ACCENT_ACTIVE_SHADOW =
  "inset 0 2px 4px rgba(74, 18, 4, 0.5), inset 0 -1px 0 rgba(255, 255, 255, 0.14), 0 1px 2px rgba(32, 30, 27, 0.22)";

export const inputsCustomizations: NonNullable<ThemeOptions["components"]> = {
  MuiButtonBase: {
    defaultProps: {
      disableRipple: false,
    },
    styleOverrides: {
      root: {
        "&:focus-visible": focusVisible,
      },
    },
  },
  MuiButton: {
    defaultProps: {
      disableElevation: true,
    },
    styleOverrides: {
      root: ({ ownerState, theme }) => ({
        borderRadius: ownerState.size === "small" ? "10px" : "12px",
        fontWeight: 600,
        textTransform: "none",
        fontSize: "0.8125rem",
        minHeight: 34,
        paddingInline: 12,
        paddingBlock: 5,
        lineHeight: 1.3,
        transition:
          "transform 150ms cubic-bezier(0.23, 1, 0.32, 1), box-shadow 150ms ease, border-color 150ms ease, background-color 150ms ease",
        "&:focus-visible": focusVisible,
        "@media (prefers-reduced-motion: reduce)": {
          transition: "none",
          "&:hover, &:active": { transform: "none" },
        },
        ...(ownerState.size === "small" && {
          minHeight: 30,
          paddingInline: 10,
          paddingBlock: 4,
          fontSize: "0.75rem",
        }),
        ...theme.applyStyles("dark", {}),
      }),
      contained: ({ theme }) => ({
        ...accentBevel,
        "@media (hover: hover)": {
          "&:hover": {
            background: "linear-gradient(180deg, #BC320C 0%, #AA2B0A 62%, #922307 100%)",
            borderColor: "rgba(255, 184, 140, 0.72)",
            boxShadow: ACCENT_HOVER_SHADOW,
          },
        },
        "&:active": {
          boxShadow: ACCENT_ACTIVE_SHADOW,
        },
        "@media (hover: hover) and (prefers-reduced-motion: no-preference)": {
          "&:hover": { transform: "translateY(-0.5px)" },
        },
        "@media (prefers-reduced-motion: no-preference)": {
          "&:active": { transform: "translateY(1px) scale(0.985)" },
        },
        "&.Mui-disabled": {
          color: "rgba(255, 255, 255, 0.85)",
          opacity: 0.48,
          filter: "saturate(0.35)",
          boxShadow: "none",
        },
        ...theme.applyStyles("dark", {}),
      }),
      outlined: ({ theme }) => ({
        border: "1px solid var(--cb-palette-divider)",
        color: "var(--cb-palette-text-primary)",
        background: "linear-gradient(180deg, #FFFFFF 0%, #F4F0E8 100%)",
        boxShadow:
          "inset 0 1px 0 rgba(255, 255, 255, 0.9), inset 0 -2px 0 rgba(32, 30, 27, 0.10), 0 2px 6px -2px rgba(32, 30, 27, 0.12)",
        "&:hover": {
          borderColor: "rgba(203, 60, 18, 0.55)",
          background: "linear-gradient(180deg, #FFFFFF 0%, #EFE9DD 100%)",
        },
        "&:active": {
          boxShadow: "inset 0 1px 3px rgba(32, 30, 27, 0.14)",
        },
        "@media (hover: hover) and (prefers-reduced-motion: no-preference)": {
          "&:hover": { transform: "translateY(-0.5px)" },
        },
        "@media (prefers-reduced-motion: no-preference)": {
          "&:active": { transform: "translateY(1px) scale(0.985)" },
        },
        "&.Mui-disabled": {
          opacity: 0.48,
          filter: "saturate(0.35)",
          boxShadow: "none",
        },
        ...theme.applyStyles("dark", {
          background: "linear-gradient(180deg, #161619 0%, #101012 100%)",
          borderColor: "#252529",
          boxShadow:
            "inset 0 1px 0 rgba(255, 255, 255, 0.06), inset 0 -2px 0 rgba(0, 0, 0, 0.5), 0 2px 6px -2px rgba(0, 0, 0, 0.55)",
          "&:hover": {
            borderColor: "rgba(255, 184, 140, 0.55)",
            background: "linear-gradient(180deg, #1C1C20 0%, #141417 100%)",
          },
        }),
      }),
      text: {
        color: "var(--cb-palette-text-primary)",
        "&:hover": {
          backgroundColor: "rgba(203, 60, 18, 0.09)",
        },
      },
    },
  },
  MuiIconButton: {
    styleOverrides: {
      root: {
        borderRadius: "10px",
        "&:focus-visible": focusVisible,
      },
    },
  },
  MuiInputBase: {
    styleOverrides: {
      root: {
        fontSize: "0.8125rem",
        lineHeight: 1.4,
      },
      input: ({ theme }) => ({
        "&::placeholder": {
          color: "#686158",
          opacity: 1,
        },
        ...theme.applyStyles("dark", {
          "&::placeholder": {
            color: "#A09A91",
            opacity: 1,
          },
        }),
      }),
    },
  },
  MuiOutlinedInput: {
    styleOverrides: {
      root: ({ theme }) => ({
        borderRadius: "12px",
        backgroundColor: "var(--cb-palette-background-paper)",
        boxShadow: "inset 0 1px 2px rgba(32, 30, 27, 0.05)",
        "& .MuiOutlinedInput-notchedOutline": {
          borderColor: "#8D8579",
          transition: "border-color 140ms ease, box-shadow 140ms ease",
        },
        "&:hover .MuiOutlinedInput-notchedOutline": {
          borderColor: "#C2350E",
        },
        "&.Mui-focused": {
          boxShadow: "0 0 0 3px rgba(203, 60, 18, 0.16)",
        },
        "&.Mui-focused .MuiOutlinedInput-notchedOutline": {
          borderColor: "var(--cb-palette-focusRing-main)",
          borderWidth: 2,
        },
        ...theme.applyStyles("dark", {
          backgroundColor: "#070708",
          "& .MuiOutlinedInput-notchedOutline": {
            borderColor: "#5C5954",
          },
          "&:hover .MuiOutlinedInput-notchedOutline": {
            borderColor: "#FFB88C",
          },
          "&.Mui-focused": {
            boxShadow: "0 0 0 3px rgba(255, 184, 140, 0.18)",
          },
        }),
      }),
      input: {
        padding: "8px 10px",
        "&.MuiInputBase-inputMultiline": {
          padding: 0,
        },
      },
      notchedOutline: {
        transition: "border-color 140ms ease",
      },
    },
  },
  MuiInputLabel: {
    styleOverrides: {
      root: {
        fontSize: "0.8125rem",
        color: "var(--cb-palette-text-secondary)",
        "&.Mui-focused": {
          color: "var(--cb-palette-focusRing-main)",
        },
      },
      shrink: {
        fontWeight: 600,
      },
    },
  },
  MuiSelect: {
    defaultProps: {
      variant: "outlined",
      size: "small",
    },
    styleOverrides: {
      select: {
        paddingTop: 8,
        paddingBottom: 8,
        fontSize: "0.8125rem",
      },
      icon: {
        color: "var(--cb-palette-text-secondary)",
      },
    },
  },
  MuiFormControl: {
    styleOverrides: {
      root: {
        minWidth: 0,
      },
    },
  },
  MuiCheckbox: {
    styleOverrides: {
      root: {
        "&:focus-visible": focusVisible,
      },
    },
  },
};
