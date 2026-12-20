import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Drawer,
  Skeleton,
  Typography,
} from "@mui/material";
import WarningAmberRoundedIcon from "@mui/icons-material/WarningAmberRounded";
import FolderOpenRoundedIcon from "@mui/icons-material/FolderOpenRounded";
import { CaseInspector } from "@/components/CaseInspector";
import { ConnectAgentGuide } from "@/components/ConnectAgentGuide";
import { LiveAgentTest, type LiveAgentEndpointPrefill } from "@/components/LiveAgentTest";
import { LoadRunDialog } from "@/components/LoadRunDialog";
import { ReleaseComparison } from "@/components/ReleaseComparison";
import { VisiPersonaStudio } from "@/components/VisiPersonaStudio";
import { AppNavbar } from "@/components/layout/AppNavbar";
import { Header } from "@/components/layout/Header";
import { SideMenu, type AppView } from "@/components/layout/SideMenu";
import { SideMenuMobile } from "@/components/layout/SideMenuMobile";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { isDemoSimulationArtifact } from "@/lib/browserDemoAgent";
import { buildComparison } from "@/lib/comparison";
import {
  emptyNotesDocument,
  loadNotes,
  saveNotes,
  type NotesDocument,
} from "@/lib/notes";
import {
  deriveGatePersonaExpression,
  loadPersonaPreference,
  savePersonaPreference,
  type PersonaExpression,
  type PersonaPreference,
} from "@/lib/persona";
import type { EndpointConfig } from "@/lib/providers";
import {
  loadBundledSample,
  loadFilesAsRun,
  loadSampleIndex,
  parseArtifactFiles,
  type ArtifactIssue,
  type LoadedRun,
  type RawArtifactFile,
} from "@/lib/reader";
import type { SampleEntry } from "@/lib/schemas";
import AppTheme from "@/theme/AppTheme";
import { FONT_MONO } from "@/theme/themePrimitives";

type LoadState =
  | { status: "loading"; label: string }
  | { status: "ready"; run: LoadedRun }
  | { status: "invalid"; label: string; issues: ArtifactIssue[] }
  | { status: "empty" };

function isDemoSimulationJson(text: string): boolean {
  try {
    return isDemoSimulationArtifact(JSON.parse(text) as unknown);
  } catch {
    return false;
  }
}

function demoSimulationIssue(file: string): ArtifactIssue {
  return {
    level: "invalid",
    file,
    path: "",
    message:
      "Browser Demo Mode simulation JSON is not an authoritative CallBench artifact and cannot be loaded into Release Comparison. Load only Python run, replay, or run-live artifacts.",
  };
}

const skipLinkSx = {
  position: "absolute",
  left: -9999,
  top: 8,
  zIndex: 2000,
  px: 1.5,
  py: 1,
  borderRadius: "6px",
  border: "1px solid var(--cb-palette-divider)",
  backgroundColor: "var(--cb-palette-background-paper)",
  color: "var(--cb-palette-text-primary)",
  fontSize: "0.8125rem",
  textDecoration: "none",
  "&:focus": {
    left: 8,
    outline: "2px solid var(--cb-palette-focusRing-main)",
    outlineOffset: 2,
  },
};

function LoadingState({ label }: { label: string }) {
  return (
    <Box
      role="status"
      aria-live="polite"
      aria-busy="true"
      data-testid="loading-state"
      sx={{ display: "grid", gap: 2 }}
    >
      <Box sx={{ display: "flex", alignItems: "center", gap: 1, color: "text.secondary" }}>
        <CircularProgress size={16} aria-hidden="true" />
        <Typography variant="body2">{label}</Typography>
      </Box>
      <Box aria-hidden="true" sx={{ display: "grid", gap: 1.5 }}>
        <Skeleton variant="rounded" height={96} />
        <Card>
          <CardContent sx={{ display: "grid", gap: 1 }}>
            <Skeleton variant="text" width="33%" height={24} />
            <Skeleton variant="text" width="100%" />
            <Skeleton variant="text" width="83%" />
            <Skeleton variant="text" width="66%" />
          </CardContent>
        </Card>
      </Box>
    </Box>
  );
}

function EmptyState({
  samples,
  onSelectSample,
  onLoadClick,
}: {
  samples: SampleEntry[];
  onSelectSample: (sampleId: string) => void;
  onLoadClick: () => void;
}) {
  return (
    <Card data-testid="empty-state" sx={{ borderStyle: "dashed", maxWidth: 720, mx: "auto" }}>
      <CardContent
        sx={{
          display: "grid",
          justifyItems: "center",
          gap: 1.5,
          textAlign: "center",
          py: 3,
        }}
      >
        <Typography component="h1" variant="h2" sx={{ fontWeight: 600 }}>
          No run loaded
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 560 }}>
          Load a saved CallBench run folder or choose a bundled sample to compare baseline and
          candidate evidence. Everything stays in your browser.
        </Typography>
        <Box sx={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 1 }}>
          <Button
            type="button"
            variant="contained"
            size="small"
            startIcon={<FolderOpenRoundedIcon aria-hidden="true" />}
            onClick={onLoadClick}
          >
            Load Local Run
          </Button>
          {samples.map((sample) => (
            <Button
              key={sample.id}
              type="button"
              variant="outlined"
              size="small"
              onClick={() => onSelectSample(sample.id)}
            >
              {sample.title}
            </Button>
          ))}
        </Box>
      </CardContent>
    </Card>
  );
}

function InvalidState({
  label,
  issues,
  onRecover,
  samples,
  onSelectSample,
}: {
  label: string;
  issues: ArtifactIssue[];
  onRecover: () => void;
  samples: SampleEntry[];
  onSelectSample: (sampleId: string) => void;
}) {
  const invalidIssues = issues.filter((issue) => issue.level === "invalid");
  const shown = invalidIssues.length > 0 ? invalidIssues : issues;
  return (
    <Card
      role="alert"
      data-testid="invalid-state"
      sx={{
        borderColor: "rgb(var(--cb-palette-error-mainChannel) / 0.4)",
        backgroundColor: "var(--cb-palette-error-bg)",
      }}
    >
      <CardContent sx={{ display: "grid", gap: 2 }}>
        <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1.5 }}>
          <WarningAmberRoundedIcon
            aria-hidden="true"
            sx={{ fontSize: 20, mt: 0.25, color: "var(--cb-palette-error-main)", flexShrink: 0 }}
          />
          <Box>
            <Typography component="h1" variant="h3" sx={{ fontWeight: 600 }}>
              Invalid CallBench artifacts
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
              Could not load {label}. The typed reader reported {shown.length} artifact error
              {shown.length === 1 ? "" : "s"}; nothing was rendered as a valid run.
            </Typography>
          </Box>
        </Box>
        <Box component="ul" sx={{ display: "grid", gap: 1, m: 0, p: 0, listStyle: "none" }}>
          {shown.map((issue, index) => (
            <Box
              component="li"
              key={`${issue.file}-${issue.path}-${index}`}
              sx={{
                borderRadius: "6px",
                border: "1px solid",
                borderColor: "rgb(var(--cb-palette-error-mainChannel) / 0.4)",
                backgroundColor: "var(--cb-palette-background-paper)",
                px: 1.5,
                py: 1,
                fontSize: "0.75rem",
                color: "var(--cb-palette-error-main)",
              }}
            >
              <Box
                sx={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: 0.75,
                  fontFamily: FONT_MONO,
                  fontSize: "0.6875rem",
                  fontWeight: 600,
                  overflowWrap: "anywhere",
                }}
              >
                <span>{issue.file}</span>
                {issue.path ? (
                  <Chip
                    label={issue.path}
                    sx={{
                      fontFamily: FONT_MONO,
                      fontSize: "0.625rem",
                      borderColor: "rgb(var(--cb-palette-error-mainChannel) / 0.4)",
                      color: "var(--cb-palette-error-main)",
                    }}
                  />
                ) : null}
              </Box>
              <Typography
                variant="body2"
                component="p"
                sx={{ mt: 0.5, color: "text.primary", overflowWrap: "anywhere" }}
              >
                {issue.message}
              </Typography>
            </Box>
          ))}
        </Box>
        <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
          <Button
            type="button"
            variant="contained"
            size="small"
            startIcon={<FolderOpenRoundedIcon aria-hidden="true" />}
            onClick={onRecover}
          >
            Choose another folder
          </Button>
          {samples.map((sample) => (
            <Button
              key={sample.id}
              type="button"
              variant="outlined"
              size="small"
              onClick={() => onSelectSample(sample.id)}
            >
              Load {sample.title}
            </Button>
          ))}
        </Box>
      </CardContent>
    </Card>
  );
}

export default function App() {
  const [samples, setSamples] = useState<SampleEntry[]>([]);
  const [selectedSampleId, setSelectedSampleId] = useState<string>("");
  const [state, setState] = useState<LoadState>({
    status: "loading",
    label: "Loading sample index…",
  });
  const [loadDialogOpen, setLoadDialogOpen] = useState(false);
  const [inspectorKey, setInspectorKey] = useState<string | null>(null);
  const [buildSelection, setBuildSelection] = useState<{
    baselineBuild?: string;
    candidateBuild?: string;
  }>({});
  const [notesDoc, setNotesDoc] = useState<NotesDocument | null>(null);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [personaPreference, setPersonaPreference] = useState<PersonaPreference>(() =>
    loadPersonaPreference(),
  );
  const [view, setView] = useState<AppView>("comparison");
  const [livePrefill, setLivePrefill] = useState<LiveAgentEndpointPrefill | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const requestIdRef = useRef(0);
  const pendingFocusKeyRef = useRef<string | null>(null);
  const isDesktop = useMediaQuery("(min-width: 900px)");

  const loadSample = useCallback(async (sample: SampleEntry) => {
    const requestId = ++requestIdRef.current;
    setInspectorKey(null);
    setBuildSelection({});
    setNotesDoc(null);
    setStorageWarning(null);
    setState({ status: "loading", label: `Loading ${sample.title}…` });
    const result = await loadBundledSample(sample);
    if (requestId !== requestIdRef.current) return;
    if (result.ok && result.run && result.run.attempts.length > 0) {
      setState({ status: "ready", run: result.run });
      setNotesDoc(loadNotes(result.run.fingerprint));
    } else if (result.ok && result.run) {
      setState({ status: "empty" });
    } else {
      setState({ status: "invalid", label: sample.title, issues: result.issues });
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const requestId = ++requestIdRef.current;
    void (async () => {
      setState({ status: "loading", label: "Loading sample index…" });
      const indexResult = await loadSampleIndex();
      if (cancelled || requestId !== requestIdRef.current) return;
      if (!indexResult.ok || !indexResult.index) {
        setSamples([]);
        setState({
          status: "invalid",
          label: "bundled sample index",
          issues: indexResult.issues,
        });
        return;
      }
      setSamples(indexResult.index.samples);
      const first = indexResult.index.samples[0];
      if (!first) {
        setState({ status: "empty" });
        return;
      }
      setSelectedSampleId(first.id);
      await loadSample(first);
    })();
    return () => {
      cancelled = true;
    };
  }, [loadSample]);

  const handleSelectSample = useCallback(
    (sampleId: string) => {
      const sample = samples.find((entry) => entry.id === sampleId);
      if (!sample) return;
      setSelectedSampleId(sampleId);
      setMobileNavOpen(false);
      void loadSample(sample);
    },
    [samples, loadSample],
  );

  const handleLoadFiles = useCallback(async (files: File[]) => {
    const requestId = ++requestIdRef.current;
    setInspectorKey(null);
    setBuildSelection({});
    setNotesDoc(null);
    setStorageWarning(null);
    setLoadDialogOpen(false);
    setState({ status: "loading", label: "Reading local artifacts in your browser…" });
    const demoIssues: ArtifactIssue[] = [];
    for (const file of files) {
      const withPath = file as File & { webkitRelativePath?: string };
      const filePath = withPath.webkitRelativePath || file.name;
      let text = "";
      try {
        text = await file.text();
      } catch {
        continue;
      }
      if (isDemoSimulationJson(text)) demoIssues.push(demoSimulationIssue(filePath));
    }
    if (requestId !== requestIdRef.current) return;
    if (demoIssues.length > 0) {
      setSelectedSampleId("");
      setState({ status: "invalid", label: "local artifact files", issues: demoIssues });
      return;
    }
    const result = await loadFilesAsRun(files);
    if (requestId !== requestIdRef.current) return;
    if (result.ok && result.run && result.run.attempts.length > 0) {
      setSelectedSampleId("");
      setState({ status: "ready", run: result.run });
      setNotesDoc(loadNotes(result.run.fingerprint));
    } else if (result.ok && result.run) {
      setState({ status: "empty" });
    } else {
      setSelectedSampleId("");
      setState({ status: "invalid", label: result.label, issues: result.issues });
    }
  }, []);

  const handleLoadLiveRunBundle = useCallback(
    (files: RawArtifactFile[], label: string) => {
      // Invalidate any in-flight bundled sample load before switching to the live bundle.
      requestIdRef.current += 1;
      setInspectorKey(null);
      setBuildSelection({});
      setNotesDoc(null);
      setStorageWarning(null);
      setMobileNavOpen(false);
      const demoIssues = files
        .filter((file) => isDemoSimulationJson(file.text))
        .map((file) => demoSimulationIssue(file.path));
      if (demoIssues.length > 0) {
        setSelectedSampleId("");
        setState({ status: "invalid", label, issues: demoIssues });
        setView("comparison");
        return;
      }
      const result = parseArtifactFiles(files, { kind: "files", label });
      if (result.ok && result.run && result.run.attempts.length > 0) {
        setSelectedSampleId("");
        setState({ status: "ready", run: result.run });
        setNotesDoc(loadNotes(result.run.fingerprint));
      } else if (result.ok && result.run) {
        setSelectedSampleId("");
        setState({ status: "empty" });
      } else {
        setSelectedSampleId("");
        setState({ status: "invalid", label: result.label, issues: result.issues });
      }
      setView("comparison");
    },
    [],
  );

  const handleTestEndpoint = useCallback((endpoint: EndpointConfig) => {
    setLivePrefill((current) => ({
      nonce: (current?.nonce ?? 0) + 1,
      config: {
        providerId: endpoint.providerId,
        baseUrl: endpoint.baseUrl,
        model: endpoint.model,
        apiKeyEnv: endpoint.apiKeyEnv,
        noApiKey: endpoint.noApiKey,
        agentMode: "live-endpoint",
      },
    }));
    setMobileNavOpen(false);
    setView("live");
  }, []);

  const handleNotesChange = useCallback((next: NotesDocument) => {
    setNotesDoc(next);
    const saved = saveNotes(next);
    setStorageWarning(
      saved
        ? null
        : "localStorage is unavailable or full; notes are kept in memory for this session only.",
    );
  }, []);

  const handlePersonaPreferenceChange = useCallback((next: PersonaPreference) => {
    setPersonaPreference(next);
    savePersonaPreference(next);
  }, []);

  const comparison = useMemo(() => {
    if (state.status !== "ready") return null;
    return buildComparison(state.run, buildSelection);
  }, [state, buildSelection]);

  const studioExpression: PersonaExpression = useMemo(() => {
    if (state.status === "ready" && comparison) {
      return deriveGatePersonaExpression({
        loadState: "ready",
        gate: comparison.gate.gate,
        risingAverageWithRegression: comparison.gate.risingAverageWithRegression,
        fixedCount: comparison.counters.fixed,
      });
    }
    return deriveGatePersonaExpression({
      loadState: state.status,
      gate: null,
      risingAverageWithRegression: false,
      fixedCount: 0,
    });
  }, [state.status, comparison]);

  const selectedPair =
    comparison && inspectorKey
      ? (comparison.pairs.find((pair) => pair.key === inspectorKey) ?? null)
      : null;

  const closeInspector = useCallback(() => {
    pendingFocusKeyRef.current = inspectorKey;
    setInspectorKey(null);
  }, [inspectorKey]);

  useEffect(() => {
    if (inspectorKey !== null || !pendingFocusKeyRef.current) return;
    const key = pendingFocusKeyRef.current;
    pendingFocusKeyRef.current = null;
    const timer = window.setTimeout(() => {
      const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-trial-key]"));
      const row = rows.find((element) => element.dataset.trialKey === key);
      row?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [inspectorKey, isDesktop, state.status]);

  const activeNotes = useMemo(() => {
    if (state.status !== "ready") return null;
    return notesDoc ?? emptyNotesDocument(state.run.fingerprint);
  }, [state, notesDoc]);

  const runReadyIsLocal =
    state.status === "ready" &&
    state.run.source.kind !== "sample" &&
    selectedSampleId === "";

  const handleNavigate = useCallback((nextView: AppView) => {
    setView(nextView);
    setMobileNavOpen(false);
  }, []);

  const sideMenuProps = {
    samples,
    selectedSampleId,
    runReadyIsLocal,
    view,
    personaPreference,
    onSelectSample: handleSelectSample,
    onNavigate: handleNavigate,
    onLoadClick: () => {
      setMobileNavOpen(false);
      setLoadDialogOpen(true);
    },
  };

  return (
    <AppTheme>
      <Box
        sx={{
          display: "flex",
          minHeight: "100vh",
          backgroundColor: "var(--cb-palette-background-default)",
          color: "var(--cb-palette-text-primary)",
        }}
      >
        <Box component="a" href="#main-content" sx={skipLinkSx}>
          Skip to main content
        </Box>

        {isDesktop ? <SideMenu {...sideMenuProps} /> : null}

        <Box
          sx={{
            flex: 1,
            minWidth: 0,
            display: "flex",
            flexDirection: "column",
          }}
        >
          {isDesktop ? (
            <Header view={view} onLoadClick={() => setLoadDialogOpen(true)} />
          ) : (
            <AppNavbar onOpenMenu={() => setMobileNavOpen(true)} />
          )}

          <Box
            component="main"
            id="main-content"
            sx={{
              flex: 1,
              width: "100%",
              maxWidth: 1600,
              mx: "auto",
              minWidth: 0,
              px: { xs: 2, md: 3 },
              py: { xs: 2, md: 2.5 },
            }}
          >
            {view === "live" ? (
              <LiveAgentTest
                figure={personaPreference.figure}
                tint={personaPreference.tint}
                onFigureChange={(figure) =>
                  handlePersonaPreferenceChange({ ...personaPreference, figure })
                }
                onLoadLiveRunBundle={handleLoadLiveRunBundle}
                prefill={livePrefill}
                onOpenConnectGuide={() => setView("connect")}
              />
            ) : view === "connect" ? (
              <ConnectAgentGuide
                onTestEndpoint={handleTestEndpoint}
                onLoadClick={() => setLoadDialogOpen(true)}
              />
            ) : (
              <>
                {state.status === "loading" ? <LoadingState label={state.label} /> : null}

                {state.status === "empty" ? (
                  <EmptyState
                    samples={samples}
                    onSelectSample={handleSelectSample}
                    onLoadClick={() => setLoadDialogOpen(true)}
                  />
                ) : null}

                {state.status === "invalid" ? (
                  <InvalidState
                    label={state.label}
                    issues={state.issues}
                    onRecover={() => setLoadDialogOpen(true)}
                    samples={samples}
                    onSelectSample={handleSelectSample}
                  />
                ) : null}

                {state.status === "ready" && comparison && activeNotes ? (
                  !isDesktop && inspectorKey && selectedPair ? (
                    <CaseInspector
                      key={selectedPair.key}
                      pair={selectedPair}
                      notes={activeNotes}
                      onNotesChange={handleNotesChange}
                      storageWarning={storageWarning}
                      variant="page"
                      isDesktop={false}
                      onClose={closeInspector}
                      personaPreference={personaPreference}
                    />
                  ) : view === "studio" ? (
                    <VisiPersonaStudio
                      figure={personaPreference.figure}
                      tint={personaPreference.tint}
                      expression={studioExpression}
                      onFigureChange={(figure) =>
                        handlePersonaPreferenceChange({ ...personaPreference, figure })
                      }
                      onTintChange={(tint) =>
                        handlePersonaPreferenceChange({ ...personaPreference, tint })
                      }
                      onBackToComparison={() => setView("comparison")}
                    />
                  ) : (
                    <ReleaseComparison
                      key={state.run.fingerprint}
                      run={state.run}
                      comparison={comparison}
                      baselineBuild={comparison.baselineBuild}
                      candidateBuild={comparison.candidateBuild}
                      onBaselineBuildChange={(baselineBuild) =>
                        setBuildSelection((current) => ({ ...current, baselineBuild }))
                      }
                      onCandidateBuildChange={(candidateBuild) =>
                        setBuildSelection((current) => ({ ...current, candidateBuild }))
                      }
                      onOpenInspector={(trialKey) => setInspectorKey(trialKey)}
                      notes={activeNotes}
                      isDesktop={isDesktop}
                      personaPreference={personaPreference}
                      onPersonaPreferenceChange={handlePersonaPreferenceChange}
                      onOpenStudio={() => setView("studio")}
                    />
                  )
                ) : null}
              </>
            )}
          </Box>

          <Box
            component="footer"
            sx={{
              borderTop: "1px solid var(--cb-palette-divider)",
              backgroundColor: "var(--cb-palette-background-paper)",
              px: 2,
              py: 1.5,
              textAlign: "center",
              fontSize: "0.6875rem",
              color: "text.secondary",
            }}
          >
            Local-only artifact reader · evaluator owns verdicts and findings · nothing is uploaded
          </Box>
        </Box>

        {!isDesktop ? (
          <SideMenuMobile
            open={mobileNavOpen}
            onClose={() => setMobileNavOpen(false)}
            {...sideMenuProps}
          />
        ) : null}

        {isDesktop && state.status === "ready" && activeNotes ? (
          <Drawer
            anchor="right"
            open={inspectorKey !== null && selectedPair !== null}
            onClose={closeInspector}
            ModalProps={{ keepMounted: false }}
            slotProps={{
              paper: {
                sx: {
                  width: "min(1160px, 100vw)",
                  maxWidth: "100vw",
                  borderLeft: "1px solid var(--cb-palette-divider)",
                  borderRight: "none",
                  borderRadius: "18px 0 0 18px",
                  boxShadow: "-18px 0 50px -24px rgba(0, 0, 0, 0.45)",
                  overflowY: "auto",
                },
              },
            }}
          >
            {inspectorKey !== null && selectedPair ? (
              <Box data-testid="inspector-sheet" sx={{ minHeight: "100%" }}>
                <CaseInspector
                  key={selectedPair.key}
                  pair={selectedPair}
                  notes={activeNotes}
                  onNotesChange={handleNotesChange}
                  storageWarning={storageWarning}
                  variant="sheet"
                  isDesktop
                  onClose={closeInspector}
                  personaPreference={personaPreference}
                />
              </Box>
            ) : null}
          </Drawer>
        ) : null}

        <LoadRunDialog
          open={loadDialogOpen}
          onOpenChange={setLoadDialogOpen}
          onLoadFiles={(files) => {
            void handleLoadFiles(files);
          }}
        />
      </Box>
    </AppTheme>
  );
}
