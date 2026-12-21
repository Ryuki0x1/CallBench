import type { ReactNode } from "react";
import { CssBaseline, ThemeProvider, createTheme } from "@mui/material";
import { componentsCustomizations } from "./customizations";
import {
  darkPalette,
  lightPalette,
  shadows,
  shape,
  typography,
} from "./themePrimitives";

export const appTheme = createTheme({
  cssVariables: {
    colorSchemeSelector: "data-mui-color-scheme",
    cssVarPrefix: "cb",
  },
  colorSchemes: {
    light: { palette: lightPalette },
    dark: { palette: darkPalette },
  },
  typography,
  shadows,
  shape,
  components: componentsCustomizations,
});

export default function AppTheme({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider
      theme={appTheme}
      defaultMode="light"
      modeStorageKey="callbench:theme"
      disableTransitionOnChange
    >
      <CssBaseline enableColorScheme />
      {children}
    </ThemeProvider>
  );
}
