import type { ThemeOptions } from "@mui/material/styles";
import type {} from "@mui/x-charts/themeAugmentation";

export const chartsCustomizations: NonNullable<ThemeOptions["components"]> = {
  MuiChartsAxis: {
    styleOverrides: {
      root: ({ theme }) => ({
        "& .MuiChartsAxis-tickLabel": {
          fill: "var(--cb-palette-text-secondary)",
          fontSize: 11,
        },
        "& .MuiChartsAxis-line, & .MuiChartsAxis-tick": {
          stroke: "#E8E2D6",
        },
        ...theme.applyStyles("dark", {
          "& .MuiChartsAxis-line, & .MuiChartsAxis-tick": {
            stroke: "#1F1F23",
          },
        }),
      }),
    },
  },
  MuiChartsGrid: {
    styleOverrides: {
      root: ({ theme }) => ({
        "& .MuiChartsGrid-line": {
          stroke: "#E8E2D6",
        },
        ...theme.applyStyles("dark", {
          "& .MuiChartsGrid-line": {
            stroke: "#1F1F23",
          },
        }),
      }),
    },
  },
  MuiChartsLegend: {
    styleOverrides: {
      root: {
        "& .MuiChartsLegend-label": {
          fill: "var(--cb-palette-text-secondary)",
          fontSize: 11,
        },
      },
    },
  },
};
