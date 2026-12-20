import type { ThemeOptions } from "@mui/material/styles";

const focusVisible = {
  outline: "2px solid var(--cb-palette-focusRing-main, #C2350E)",
  outlineOffset: 2,
};

export const dataDisplayCustomizations: NonNullable<ThemeOptions["components"]> = {
  MuiChip: {
    defaultProps: {
      variant: "outlined",
      size: "small",
    },
    styleOverrides: {
      root: {
        borderRadius: "999px",
        height: "auto",
        minHeight: 22,
        fontWeight: 600,
        fontSize: "0.6875rem",
        lineHeight: 1.35,
        borderColor: "var(--cb-palette-divider)",
        boxShadow: "inset 0 1px 0 rgba(255, 255, 255, 0.35)",
        "&:focus-visible": focusVisible,
      },
      label: {
        paddingInline: 8,
        paddingBlock: 2,
        overflow: "visible",
        textOverflow: "clip",
        whiteSpace: "nowrap",
      },
      outlined: {
        backgroundColor: "var(--cb-palette-background-paper)",
        "&.MuiChip-colorPrimary": {
          borderColor: "rgb(var(--cb-palette-primary-mainChannel) / 0.4)",
        },
      },
    },
  },
  MuiTableContainer: {
    styleOverrides: {
      root: {
        width: "100%",
        overflowX: "auto",
        borderRadius: "14px",
      },
    },
  },
  MuiTable: {
    styleOverrides: {
      root: {
        borderCollapse: "separate",
        borderSpacing: 0,
      },
    },
  },
  MuiTableHead: {
    styleOverrides: {
      root: {
        backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
      },
    },
  },
  MuiTableCell: {
    styleOverrides: {
      root: {
        borderBottom: "1px solid var(--cb-palette-divider)",
        padding: "10px 12px",
        verticalAlign: "top",
        fontSize: "0.75rem",
        lineHeight: 1.45,
        color: "var(--cb-palette-text-primary)",
      },
      head: {
        fontWeight: 600,
        fontSize: "0.6875rem",
        letterSpacing: "0.03em",
        textTransform: "uppercase",
        color: "var(--cb-palette-text-secondary)",
        whiteSpace: "normal",
      },
      sizeSmall: {
        padding: "6px 8px",
      },
    },
  },
  MuiTableRow: {
    styleOverrides: {
      root: {
        "&:last-child td": {
          borderBottom: 0,
        },
        "&.MuiTableRow-hover:hover": {
          backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
        },
        "&:focus-visible": {
          outline: "2px solid var(--cb-palette-focusRing-main, #C2350E)",
          outlineOffset: -2,
          backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
        },
      },
    },
  },
  MuiTabs: {
    styleOverrides: {
      root: {
        minHeight: 36,
        borderBottom: "1px solid var(--cb-palette-divider)",
        "& .MuiTabs-flexContainer": {
          gap: 2,
        },
      },
      scroller: {
        overflowX: "auto",
        scrollbarWidth: "thin",
      },
      indicator: {
        height: 2,
        backgroundColor: "var(--cb-palette-focusRing-main)",
      },
    },
  },
  MuiTab: {
    styleOverrides: {
      root: {
        minHeight: 36,
        minWidth: 0,
        padding: "6px 12px",
        textTransform: "none",
        fontWeight: 600,
        fontSize: "0.75rem",
        lineHeight: 1.4,
        color: "var(--cb-palette-text-secondary)",
        "&.Mui-selected": {
          color: "var(--cb-palette-text-primary)",
        },
        "&:focus-visible": focusVisible,
      },
    },
  },
  MuiTooltip: {
    styleOverrides: {
      tooltip: {
        backgroundColor: "var(--cb-palette-text-primary)",
        color: "var(--cb-palette-background-paper)",
        fontSize: "0.6875rem",
        borderRadius: "10px",
        padding: "6px 8px",
        maxWidth: 360,
      },
      arrow: {
        color: "var(--cb-palette-text-primary)",
      },
    },
  },
  MuiAvatar: {
    styleOverrides: {
      root: {
        fontSize: "0.75rem",
        fontWeight: 700,
      },
    },
  },
  MuiList: {
    styleOverrides: {
      root: {
        paddingTop: 4,
        paddingBottom: 4,
      },
    },
  },
};
