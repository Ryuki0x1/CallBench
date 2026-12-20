import { AppBar, Box, Breadcrumbs, Toolbar, Typography } from "@mui/material";
import FolderOpenRoundedIcon from "@mui/icons-material/FolderOpenRounded";
import { TactileButton } from "@/components/ui";
import type { AppView } from "./SideMenu";
import { ThemeToggle } from "./ThemeToggle";

export interface HeaderProps {
  view: AppView;
  onLoadClick: () => void;
}

const VIEW_LABELS: Record<AppView, string> = {
  comparison: "Release Comparison",
  live: "Live Agent Test",
  connect: "Connect Your Agent",
  studio: "Agent Persona Lab",
};

/** Desktop (>= md) header with breadcrumbs, Load Local Run, and theme toggle. */
export function Header({ view, onLoadClick }: HeaderProps) {
  const viewLabel = VIEW_LABELS[view];
  return (
    <AppBar
      position="sticky"
      data-testid="app-header"
      sx={{ display: { xs: "none", md: "block" }, zIndex: (theme) => theme.zIndex.appBar }}
    >
      <Toolbar sx={{ minHeight: 56, px: { md: 3 }, justifyContent: "space-between", gap: 2 }}>
        <Breadcrumbs aria-label="Breadcrumb" separator="/" sx={{ minWidth: 0 }}>
          <Typography variant="body2" color="text.secondary">
            CallBench
          </Typography>
          <Typography variant="body2" color="text.primary" sx={{ fontWeight: 600 }}>
            {viewLabel}
          </Typography>
        </Breadcrumbs>
        <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexShrink: 0 }}>
          <TactileButton
            tone="neutral"
            size="sm"
            startIcon={<FolderOpenRoundedIcon aria-hidden="true" sx={{ fontSize: 17 }} />}
            data-testid="load-local-run-header"
            onClick={onLoadClick}
            sx={{ minHeight: 34, px: 1.5, borderRadius: "11px" }}
          >
            Load Local Run
          </TactileButton>
          <ThemeToggle />
        </Box>
      </Toolbar>
    </AppBar>
  );
}
