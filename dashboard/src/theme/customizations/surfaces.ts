import type { ThemeOptions } from "@mui/material/styles";

export const surfacesCustomizations: NonNullable<ThemeOptions["components"]> = {
  MuiPaper: {
    styleOverrides: {
      root: {
        backgroundImage: "none",
      },
    },
  },
  MuiCard: {
    styleOverrides: {
      root: ({ theme }) => ({
        borderRadius: "16px",
        border: "1px solid rgba(32, 30, 27, 0.11)",
        backgroundColor: "var(--cb-palette-background-paper)",
        backgroundImage: "none",
        boxShadow:
          "0 1px 2px rgba(32, 30, 27, 0.04), 0 8px 20px -14px rgba(32, 30, 27, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.9)",
        ...theme.applyStyles("dark", {
          backgroundColor: "#0D0D0F",
          backgroundImage: "none",
          borderColor: "rgba(255, 255, 255, 0.09)",
          boxShadow:
            "0 1px 2px rgba(0, 0, 0, 0.6), inset 0 1px 0 rgba(255, 255, 255, 0.04)",
        }),
      }),
    },
  },
  MuiCardContent: {
    styleOverrides: {
      root: {
        padding: 16,
        "&:last-child": {
          paddingBottom: 16,
        },
      },
    },
  },
  MuiCardHeader: {
    styleOverrides: {
      root: {
        padding: "14px 16px 0",
      },
      title: {
        fontSize: "0.875rem",
        fontWeight: 600,
      },
      subheader: {
        fontSize: "0.75rem",
        color: "var(--cb-palette-text-secondary)",
      },
    },
  },
  MuiDivider: {
    styleOverrides: {
      root: {
        borderColor: "var(--cb-palette-divider)",
      },
    },
  },
  MuiAccordion: {
    styleOverrides: {
      root: ({ theme }) => ({
        border: "1px solid var(--cb-palette-divider)",
        borderRadius: "14px",
        boxShadow: "inset 0 1px 0 rgba(255, 255, 255, 0.6)",
        backgroundImage: "none",
        backgroundColor: "var(--cb-palette-background-paper)",
        overflow: "hidden",
        "&::before": {
          display: "none",
        },
        ...theme.applyStyles("dark", {
          backgroundColor: "#0A0A0C",
          boxShadow: "inset 0 1px 0 rgba(255, 255, 255, 0.05)",
        }),
      }),
    },
  },
};
