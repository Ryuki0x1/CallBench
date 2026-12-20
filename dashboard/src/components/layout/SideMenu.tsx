import type { HTMLAttributes } from "react";
import {
  Box,
  Drawer,
  FormControl,
  List,
  ListItem,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  MenuItem,
  Select,
  Typography,
} from "@mui/material";
import CompareArrowsRoundedIcon from "@mui/icons-material/CompareArrowsRounded";
import FaceRetouchingNaturalRoundedIcon from "@mui/icons-material/FaceRetouchingNaturalRounded";
import FolderOpenRoundedIcon from "@mui/icons-material/FolderOpenRounded";
import RecordVoiceOverRoundedIcon from "@mui/icons-material/RecordVoiceOverRounded";
import CableRoundedIcon from "@mui/icons-material/CableRounded";
import { PersonaThumbnail } from "@/components/AgentPersona";
import { CallBenchLogo, TactileButton } from "@/components/ui";
import { PERSONA_FIGURE_LABELS, type PersonaPreference } from "@/lib/persona";
import type { SampleEntry } from "@/lib/schemas";
import { FONT_MONO } from "@/theme/themePrimitives";

export const DRAWER_WIDTH = 240;

export type AppView = "comparison" | "live" | "connect" | "studio";

export interface SideMenuContentProps {
  samples: SampleEntry[];
  selectedSampleId: string;
  runReadyIsLocal: boolean;
  view: AppView;
  personaPreference: PersonaPreference;
  onSelectSample: (sampleId: string) => void;
  onNavigate: (view: AppView) => void;
  onLoadClick: () => void;
  showLoadButton?: boolean;
}

export function SideMenuContent({
  samples,
  selectedSampleId,
  runReadyIsLocal,
  view,
  personaPreference,
  onSelectSample,
  onNavigate,
  onLoadClick,
  showLoadButton = true,
}: SideMenuContentProps) {
  const figureLabel = PERSONA_FIGURE_LABELS[personaPreference.figure];
  return (
    <Box
      data-testid="side-menu"
      sx={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
        overflowY: "auto",
        backgroundColor: "var(--cb-palette-background-paper)",
      }}
    >
      <Box
        sx={{
          display: "flex",
          alignItems: "center",
          gap: 1.25,
          px: 2,
          py: 1.75,
          borderBottom: "1px solid var(--cb-palette-divider)",
        }}
      >
        <CallBenchLogo size={32} />
        <Box sx={{ minWidth: 0 }}>
          <Typography sx={{ fontSize: "1.0625rem", fontWeight: 700, lineHeight: 1.2, letterSpacing: "-0.01em" }}>
            CallBench
          </Typography>
          <Typography variant="caption" color="text.secondary" noWrap sx={{ display: "block" }}>
            Release verification console
          </Typography>
        </Box>
      </Box>

      <Box sx={{ display: "grid", gap: 2, p: 2 }}>
        <FormControl size="small" fullWidth>
          <Typography
            component="label"
            id="sample-switcher-label"
            htmlFor="sample-switcher"
            variant="caption"
            color="text.secondary"
            sx={{ mb: 0.5, fontWeight: 600 }}
          >
            Run / Sample
          </Typography>
          <Select
            labelId="sample-switcher-label"
            id="sample-switcher"
            SelectDisplayProps={
              { "data-testid": "sample-switcher" } as unknown as HTMLAttributes<HTMLDivElement>
            }
            value={selectedSampleId}
            onChange={(event) => onSelectSample(String(event.target.value))}
            disabled={samples.length === 0}
            displayEmpty
            renderValue={(selected) => {
              const sample = samples.find((entry) => entry.id === selected);
              if (sample) {
                return (
                  <Box
                    component="span"
                    sx={{
                      display: "block",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {sample.title}
                  </Box>
                );
              }
              if (runReadyIsLocal) return "Local run loaded";
              return samples.length === 0 ? "No bundled samples" : "Select sample";
            }}
            MenuProps={{
              slotProps: { paper: { sx: { maxWidth: 340 } } },
            }}
          >
            {samples.map((sample) => (
              <MenuItem key={sample.id} value={sample.id}>
                <Box sx={{ display: "grid", gap: 0.25, minWidth: 0 }}>
                  <Box component="span" sx={{ fontSize: 13, lineHeight: 1.35 }}>
                    {sample.title}
                  </Box>
                  <Box
                    component="span"
                    sx={{
                      fontFamily: FONT_MONO,
                      fontSize: 10,
                      color: "text.secondary",
                      overflowWrap: "anywhere",
                    }}
                  >
                    {sample.id}
                  </Box>
                </Box>
              </MenuItem>
            ))}
          </Select>
        </FormControl>

        <List disablePadding sx={{ display: "grid", gap: 0.5 }}>
          <ListItem disablePadding>
            <ListItemButton
              component="button"
              type="button"
              selected={view === "comparison"}
              aria-current={view === "comparison" ? "page" : undefined}
              onClick={() => onNavigate("comparison")}
            >
              <ListItemIcon>
                <CompareArrowsRoundedIcon fontSize="small" aria-hidden="true" />
              </ListItemIcon>
              <ListItemText primary="Release Comparison" />
            </ListItemButton>
          </ListItem>
          <ListItem disablePadding>
            <ListItemButton
              component="button"
              type="button"
              selected={view === "live"}
              aria-current={view === "live" ? "page" : undefined}
              onClick={() => onNavigate("live")}
            >
              <ListItemIcon>
                <RecordVoiceOverRoundedIcon fontSize="small" aria-hidden="true" />
              </ListItemIcon>
              <ListItemText primary="Live Agent Test" />
            </ListItemButton>
          </ListItem>
          <ListItem disablePadding>
            <ListItemButton
              component="button"
              type="button"
              selected={view === "connect"}
              aria-current={view === "connect" ? "page" : undefined}
              onClick={() => onNavigate("connect")}
            >
              <ListItemIcon>
                <CableRoundedIcon fontSize="small" aria-hidden="true" />
              </ListItemIcon>
              <ListItemText primary="Connect Your Agent" />
            </ListItemButton>
          </ListItem>
          <ListItem disablePadding>
            <ListItemButton
              component="button"
              type="button"
              selected={view === "studio"}
              aria-current={view === "studio" ? "page" : undefined}
              onClick={() => onNavigate("studio")}
            >
              <ListItemIcon>
                <FaceRetouchingNaturalRoundedIcon fontSize="small" aria-hidden="true" />
              </ListItemIcon>
              <ListItemText primary="Agent Persona Lab" />
            </ListItemButton>
          </ListItem>
        </List>

        {showLoadButton ? (
          <TactileButton
            tone="neutral"
            size="sm"
            fullWidth
            startIcon={<FolderOpenRoundedIcon aria-hidden="true" sx={{ fontSize: 17 }} />}
            data-testid="load-local-run-menu"
            onClick={onLoadClick}
            sx={{ minHeight: 36, borderRadius: "12px" }}
          >
            Load Local Run
          </TactileButton>
        ) : null}

        <Box
          data-testid="side-persona-summary"
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 1,
            p: 1.25,
            borderRadius: "14px",
            border: "1px solid var(--cb-palette-divider)",
            backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
          }}
        >
          <PersonaThumbnail
            figure={personaPreference.figure}
            tint={personaPreference.tint}
            size={32}
            title={`${figureLabel} persona summary`}
          />
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="caption" color="text.secondary" sx={{ display: "block" }}>
              Agent persona
            </Typography>
            <Typography variant="body2" noWrap sx={{ fontWeight: 600 }}>
              {figureLabel} · {personaPreference.enabled ? "Visible" : "Hidden"}
            </Typography>
          </Box>
        </Box>
      </Box>

      <Box
        sx={{
          mt: "auto",
          px: 2,
          py: 1.5,
          borderTop: "1px solid var(--cb-palette-divider)",
        }}
      >
        <Typography variant="caption" color="text.secondary">
          Local-only · nothing uploaded
        </Typography>
      </Box>
    </Box>
  );
}

export interface SideMenuProps extends SideMenuContentProps {}

/** Permanent 240px desktop sidebar. */
export function SideMenu(props: SideMenuProps) {
  return (
    <Drawer
      variant="permanent"
      open
      data-testid="side-menu-drawer"
      sx={{
        width: DRAWER_WIDTH,
        flexShrink: 0,
        display: { xs: "none", md: "block" },
        "& .MuiDrawer-paper": {
          width: DRAWER_WIDTH,
          boxSizing: "border-box",
          overflowX: "hidden",
        },
      }}
    >
      <SideMenuContent {...props} showLoadButton={false} />
    </Drawer>
  );
}
