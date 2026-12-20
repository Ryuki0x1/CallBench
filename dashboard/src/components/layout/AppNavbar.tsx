import { AppBar, Box, IconButton, Toolbar, Typography } from "@mui/material";
import MenuRoundedIcon from "@mui/icons-material/MenuRounded";
import { CallBenchLogo } from "@/components/ui";
import { ThemeToggle } from "./ThemeToggle";

export interface AppNavbarProps {
  onOpenMenu: () => void;
}

/** Sticky narrow (< md) top bar with hamburger drawer trigger and theme toggle. */
export function AppNavbar({ onOpenMenu }: AppNavbarProps) {
  return (
    <AppBar
      position="sticky"
      data-testid="app-navbar"
      sx={{
        display: { xs: "block", md: "none" },
        zIndex: (theme) => theme.zIndex.drawer + 1,
      }}
    >
      <Toolbar sx={{ minHeight: 56, px: 2, gap: 1 }}>
        <IconButton
          type="button"
          edge="start"
          color="inherit"
          size="small"
          data-testid="menu-button"
          aria-label="Open navigation menu"
          onClick={onOpenMenu}
          sx={{
            borderRadius: "10px",
            border: "1px solid var(--cb-palette-divider)",
            backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
          }}
        >
          <MenuRoundedIcon fontSize="small" aria-hidden="true" />
        </IconButton>
        <Box sx={{ display: "flex", alignItems: "center", gap: 1, flex: 1, minWidth: 0 }}>
          <CallBenchLogo size={28} />
          <Typography variant="subtitle1" noWrap sx={{ fontWeight: 700 }}>
            CallBench
          </Typography>
        </Box>
        <ThemeToggle />
      </Toolbar>
    </AppBar>
  );
}
