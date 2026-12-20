import { IconButton } from "@mui/material";
import { useColorScheme } from "@mui/material/styles";
import DarkModeRoundedIcon from "@mui/icons-material/DarkModeRounded";
import LightModeRoundedIcon from "@mui/icons-material/LightModeRounded";

/**
 * 1-click Light/Dark toggle backed by MUI's color-scheme manager
 * (`data-mui-color-scheme` + `callbench:theme` storage key).
 */
export function ThemeToggle() {
  const { mode, setMode } = useColorScheme();
  const isDark = mode === "dark";
  const nextMode = isDark ? "light" : "dark";
  return (
    <IconButton
      type="button"
      size="small"
      color="inherit"
      data-testid="theme-toggle"
      aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
      onClick={() => setMode(nextMode)}
      sx={(theme) => ({
        width: 36,
        height: 36,
        borderRadius: "999px",
        border: "1px solid var(--cb-palette-divider)",
        backgroundColor: "var(--cb-palette-background-paper)",
        color: "var(--cb-palette-text-primary)",
        boxShadow:
          "inset 0 1px 0 rgba(255, 255, 255, 0.9), inset 0 -2px 0 rgba(32, 30, 27, 0.08), 0 2px 6px -2px rgba(32, 30, 27, 0.12)",
        transition:
          "transform 150ms cubic-bezier(0.23, 1, 0.32, 1), box-shadow 150ms ease, border-color 150ms ease",
        "&:hover": {
          borderColor: "rgba(203, 60, 18, 0.55)",
        },
        "@media (hover: hover) and (prefers-reduced-motion: no-preference)": {
          "&:hover": { transform: "translateY(-0.5px)" },
        },
        "@media (prefers-reduced-motion: no-preference)": {
          "&:active": { transform: "translateY(1px) scale(0.985)" },
        },
        ...theme.applyStyles("dark", {
          backgroundColor: "#141417",
          borderColor: "#252529",
          boxShadow:
            "inset 0 1px 0 rgba(255, 255, 255, 0.06), inset 0 -2px 0 rgba(0, 0, 0, 0.5), 0 2px 6px -2px rgba(0, 0, 0, 0.6)",
        }),
        "@media (prefers-reduced-motion: reduce)": {
          transition: "none",
          "&:hover, &:active": { transform: "none" },
        },
      })}
    >
      {isDark ? (
        <LightModeRoundedIcon fontSize="small" aria-hidden="true" />
      ) : (
        <DarkModeRoundedIcon fontSize="small" aria-hidden="true" />
      )}
    </IconButton>
  );
}
