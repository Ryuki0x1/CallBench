import type { ThemeOptions } from "@mui/material/styles";

const focusVisible = {
  outline: "2px solid var(--cb-palette-focusRing-main, #C2350E)",
  outlineOffset: 2,
};

export const navigationCustomizations: NonNullable<ThemeOptions["components"]> = {
  MuiAppBar: {
    defaultProps: {
      elevation: 0,
      color: "transparent",
    },
    styleOverrides: {
      root: ({ theme }) => ({
        backgroundColor: "rgba(255, 255, 255, 0.96)",
        backgroundImage: "none",
        color: "var(--cb-palette-text-primary)",
        borderBottom: "1px solid var(--cb-palette-divider)",
        boxShadow: "0 1px 2px rgba(32, 30, 27, 0.06)",
        ...theme.applyStyles("dark", {
          backgroundColor: "rgba(10, 10, 12, 0.96)",
          boxShadow: "0 2px 8px -6px rgba(0, 0, 0, 0.85)",
        }),
      }),
    },
  },
  MuiToolbar: {
    styleOverrides: {
      root: {
        minHeight: 56,
        paddingInline: 16,
        gap: 8,
        "@media (min-width: 0px)": {
          minHeight: 56,
        },
      },
    },
  },
  MuiDrawer: {
    styleOverrides: {
      paper: {
        backgroundColor: "var(--cb-palette-background-paper)",
        backgroundImage: "none",
        borderRight: "1px solid var(--cb-palette-divider)",
        boxShadow: "none",
      },
    },
  },
  MuiListItemButton: {
    defaultProps: {
      disableRipple: true,
    },
    styleOverrides: {
      root: ({ theme }) => ({
        borderRadius: "12px",
        minHeight: 38,
        paddingInline: 12,
        paddingBlock: 7,
        gap: 8,
        color: "var(--cb-palette-text-secondary)",
        border: "1px solid transparent",
        transition:
          "background-color 160ms ease, color 160ms ease, border-color 160ms ease, box-shadow 180ms ease",
        "& .MuiListItemIcon-root": {
          color: "inherit",
        },
        "&:hover": {
          backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
          color: "var(--cb-palette-text-primary)",
        },
        "&.Mui-selected": {
          backgroundColor: "#FDECE5",
          color: "#9A2B0C",
          fontWeight: 600,
          borderColor: "rgba(203, 60, 18, 0.34)",
          boxShadow: "inset 0 1px 0 rgba(255, 255, 255, 0.6)",
        },
        "&.Mui-selected:hover": {
          backgroundColor: "#FADDD1",
          color: "#7C2008",
        },
        "&.Mui-selected .MuiListItemText-primary": {
          fontWeight: 700,
        },
        "&:focus-visible": focusVisible,
        "@media (prefers-reduced-motion: reduce)": { transition: "none" },
        ...theme.applyStyles("dark", {
          "&.Mui-selected": {
            backgroundColor: "rgba(217, 72, 26, 0.22)",
            color: "#FFD5B8",
            borderColor: "rgba(255, 184, 140, 0.42)",
            boxShadow: "inset 0 1px 0 rgba(255, 255, 255, 0.12)",
          },
          "&.Mui-selected:hover": {
            backgroundColor: "rgba(217, 72, 26, 0.32)",
            color: "#FFFFFF",
          },
        }),
      }),
    },
  },
  MuiListItemIcon: {
    styleOverrides: {
      root: {
        minWidth: 0,
        color: "inherit",
        "& svg": {
          fontSize: 18,
        },
      },
    },
  },
  MuiListItemText: {
    styleOverrides: {
      primary: {
        fontSize: "0.8125rem",
        fontWeight: 500,
      },
      secondary: {
        fontSize: "0.6875rem",
      },
    },
  },
  MuiMenu: {
    styleOverrides: {
      paper: {
        borderRadius: "14px",
        border: "1px solid var(--cb-palette-divider)",
        backgroundColor: "var(--cb-palette-background-paper)",
        backgroundImage: "none",
        boxShadow: "0 16px 40px -16px rgba(32, 30, 27, 0.32)",
        minWidth: 220,
      },
      list: {
        padding: 4,
      },
    },
  },
  MuiMenuItem: {
    styleOverrides: {
      root: {
        borderRadius: "10px",
        minHeight: 34,
        fontSize: "0.8125rem",
        "&:focus-visible": focusVisible,
        "&.Mui-selected": {
          backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
        },
        "&.Mui-selected:hover": {
          backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
        },
      },
    },
  },
  MuiBreadcrumbs: {
    styleOverrides: {
      root: {
        fontSize: "0.75rem",
        color: "var(--cb-palette-text-secondary)",
      },
      separator: {
        marginInline: 6,
      },
    },
  },
};
