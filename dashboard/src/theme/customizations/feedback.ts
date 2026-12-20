import type { ThemeOptions } from "@mui/material/styles";

export const feedbackCustomizations: NonNullable<ThemeOptions["components"]> = {
  MuiAlert: {
    styleOverrides: {
      root: {
        borderRadius: "14px",
        alignItems: "flex-start",
        padding: "10px 14px",
        fontSize: "0.8125rem",
        border: "1px solid var(--cb-palette-divider)",
        boxShadow: "inset 0 1px 0 rgba(255, 255, 255, 0.35)",
      },
      icon: {
        marginTop: 1,
        marginRight: 8,
        padding: 0,
        "& svg": {
          fontSize: 18,
        },
      },
      message: {
        padding: 0,
        lineHeight: 1.5,
      },
      action: {
        paddingTop: 0,
      },
    },
  },
  MuiAlertTitle: {
    styleOverrides: {
      root: {
        fontWeight: 600,
        marginBottom: 2,
      },
    },
  },
  MuiDialog: {
    styleOverrides: {
      paper: ({ theme }) => ({
        borderRadius: "18px",
        border: "1px solid var(--cb-palette-divider)",
        backgroundImage: "none",
        backgroundColor: "var(--cb-palette-background-paper)",
        boxShadow: "0 24px 64px -24px rgba(32, 30, 27, 0.42)",
        maxHeight: "90vh",
        ...theme.applyStyles("dark", {
          boxShadow: "0 28px 70px -24px rgba(0, 0, 0, 0.85)",
        }),
      }),
    },
  },
  MuiDialogTitle: {
    styleOverrides: {
      root: {
        fontSize: "0.9375rem",
        fontWeight: 600,
        padding: "16px 20px 8px",
      },
    },
  },
  MuiDialogContent: {
    styleOverrides: {
      root: {
        padding: "8px 20px 12px",
      },
    },
  },
  MuiDialogContentText: {
    styleOverrides: {
      root: {
        fontSize: "0.8125rem",
        color: "var(--cb-palette-text-secondary)",
      },
    },
  },
  MuiDialogActions: {
    styleOverrides: {
      root: {
        padding: "8px 20px 16px",
        gap: 8,
      },
    },
  },
  MuiSkeleton: {
    styleOverrides: {
      root: {
        backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
        borderRadius: "12px",
      },
    },
  },
  MuiBackdrop: {
    styleOverrides: {
      root: {
        backgroundColor: "rgba(0, 0, 0, 0.62)",
        backdropFilter: "blur(2px)",
      },
    },
  },
  MuiCircularProgress: {
    styleOverrides: {
      root: {
        color: "var(--cb-palette-focusRing-main)",
      },
    },
  },
};
