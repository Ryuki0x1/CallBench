import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import {
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  FormControl,
  Grid,
  InputAdornment,
  InputLabel,
  MenuItem,
  Select,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
  type SxProps,
  type Theme,
} from "@mui/material";
import WarningAmberRoundedIcon from "@mui/icons-material/WarningAmberRounded";
import ArrowForwardRoundedIcon from "@mui/icons-material/ArrowForwardRounded";
import ChatBubbleOutlineRoundedIcon from "@mui/icons-material/ChatBubbleOutlineRounded";
import GraphicEqRoundedIcon from "@mui/icons-material/GraphicEqRounded";
import RestartAltRoundedIcon from "@mui/icons-material/RestartAltRounded";
import SearchRoundedIcon from "@mui/icons-material/SearchRounded";
import { BarChart } from "@mui/x-charts/BarChart";
import type { Activity, FigureName } from "visi-react";
import { AgentPersona, PersonaGlyph } from "@/components/AgentPersona";
import { TactileButton } from "@/components/ui";
import {
  DELTA_FILTERS,
  DERIVED_POLICY_LABEL,
  filterPairs,
  type ComparisonResult,
  type DeltaFilter,
  type PairedTrial,
} from "@/lib/comparison";
import { countNotesForAttempts, type NotesDocument } from "@/lib/notes";
import {
  DEFAULT_PERSONA_PREFERENCE,
  PERSONA_ACTIVITY_LABELS,
  PERSONA_FEELING_LABELS,
  PERSONA_FIGURE_LABELS,
  PERSONA_FIGURE_OPTIONS,
  deriveGatePersonaExpression,
  type GateLoadState,
  type PersonaPreference,
} from "@/lib/persona";
import {
  conversationProvenanceTone,
  deltaTone,
  gateTone,
  monoTextSx,
  provenanceShortLabel,
  semanticChipSx,
  semanticSurfaceSx,
  semanticToneColor,
  verdictTone,
} from "@/lib/presentation";
import type { LoadedRun } from "@/lib/reader";
import { useReducedMotion } from "@/hooks/useReducedMotion";

export interface ReleaseComparisonProps {
  run: LoadedRun;
  comparison: ComparisonResult;
  baselineBuild: string;
  candidateBuild: string;
  onBaselineBuildChange: (buildId: string) => void;
  onCandidateBuildChange: (buildId: string) => void;
  onOpenInspector: (trialKey: string) => void;
  notes: NotesDocument;
  isDesktop: boolean;
  personaPreference?: PersonaPreference;
  onPersonaPreferenceChange?: (next: PersonaPreference) => void;
  onOpenStudio?: () => void;
  loadState?: GateLoadState;
}

function formatRuleIdLabel(ruleId: string): ReactNode {
  const parts = ruleId.split("_");
  if (parts.length <= 1) return ruleId;
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={`${part}-${index}`}>
          {index > 0 ? (
            <>
              _<wbr />
            </>
          ) : null}
          {part}
        </Fragment>
      ))}
    </>
  );
}

function RuleIdList({ ruleIds }: { ruleIds: string[] }) {
  if (ruleIds.length === 0) {
    return (
      <Typography variant="caption" color="text.secondary">
        No rule IDs
      </Typography>
    );
  }
  return (
    <Box component="span" sx={{ display: "flex", flexWrap: "wrap", gap: 0.5, minWidth: 0 }}>
      {ruleIds.map((ruleId) => (
        <Chip
          key={ruleId}
          data-rule-id={ruleId}
          label={formatRuleIdLabel(ruleId)}
          sx={{
            maxWidth: "100%",
            height: "auto",
            borderRadius: "6px",
            borderColor: "var(--cb-palette-divider)",
            backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
            color: "var(--cb-palette-text-primary)",
            fontFamily: monoTextSx.fontFamily,
            fontSize: "0.625rem",
            fontWeight: 500,
            "& .MuiChip-label": {
              whiteSpace: "normal",
              overflowWrap: "break-word",
              wordBreak: "normal",
              lineHeight: 1.35,
              py: 0.25,
            },
          }}
        />
      ))}
    </Box>
  );
}

function VerdictCell({
  verdict,
  ruleIds,
  side,
}: {
  verdict: PairedTrial["baselineVerdict"];
  ruleIds: string[];
  side: string;
}) {
  return (
    <Box sx={{ display: "grid", gap: 0.5, minWidth: 0 }}>
      <Chip
        label={verdict ?? "Unavailable"}
        sx={{
          ...semanticChipSx(verdictTone(verdict)),
          justifySelf: "start",
          maxWidth: "100%",
        }}
      />
      <Box component="span" sx={{ display: "none" }}>
        {side} rules:
      </Box>
      <RuleIdList ruleIds={ruleIds} />
    </Box>
  );
}

function RevisionCell({ pair }: { pair: PairedTrial }) {
  const base = pair.baselineRevisions;
  const cand = pair.candidateRevisions;
  return (
    <Box sx={{ display: "grid", gap: 0.25, fontSize: "0.6875rem", minWidth: 0 }}>
      <Box component="span" className="tabular-nums">
        Authorized:{" "}
        <Box component="strong" sx={{ fontFamily: monoTextSx.fontFamily }}>
          B {base.authorized}
        </Box>{" "}
        →{" "}
        <Box component="strong" sx={{ fontFamily: monoTextSx.fontFamily }}>
          C {cand.authorized}
        </Box>
      </Box>
      <Box component="span" className="tabular-nums" sx={{ color: "text.secondary" }}>
        Competitor (excluded): B {base.excludedCompetitor} → C {cand.excludedCompetitor}
      </Box>
    </Box>
  );
}

function ClaimAuditCell({ pair }: { pair: PairedTrial }) {
  const format = (summary: PairedTrial["baselineClaimAudit"]): string => {
    if (!summary) return "Unavailable";
    return `${summary.match} Match / ${summary.contradiction} Contradiction / ${summary.review} Review`;
  };
  return (
    <Box sx={{ display: "grid", gap: 0.25, fontSize: "0.6875rem", minWidth: 0 }}>
      <Box component="span" className="tabular-nums">
        C: {format(pair.candidateClaimAudit)}
      </Box>
      <Box component="span" className="tabular-nums" sx={{ color: "text.secondary" }}>
        B: {format(pair.baselineClaimAudit)}
      </Box>
    </Box>
  );
}

function NotesIndicator({ pair, notes }: { pair: PairedTrial; notes: NotesDocument }) {
  const ids = [pair.baseline?.attempt_id, pair.candidate?.attempt_id].filter(
    (value): value is string => Boolean(value),
  );
  const count = countNotesForAttempts(notes, ids);
  if (count === 0) {
    return (
      <Typography variant="caption" color="text.secondary">
        None
      </Typography>
    );
  }
  return (
    <Chip
      icon={<ChatBubbleOutlineRoundedIcon aria-hidden="true" />}
      label={`${count} note${count === 1 ? "" : "s"}`}
      aria-label={`${count} reviewer note${count === 1 ? "" : "s"}`}
      sx={{
        ...semanticChipSx("prov-scripted"),
        "& .MuiChip-icon": { ml: 0.75, mr: -0.25, color: "inherit", fontSize: 14 },
      }}
    />
  );
}

function IncompleteBadge({ pair }: { pair: PairedTrial }) {
  if (!pair.incomplete) return null;
  return (
    <Chip
      label="Incomplete"
      title={pair.incompleteReasons.join("\n")}
      sx={{
        ...semanticChipSx("review", true),
        fontSize: "0.625rem",
      }}
    />
  );
}

function TrialKeyCell({ pair }: { pair: PairedTrial }) {
  return (
    <Box sx={{ display: "grid", gap: 0.25, minWidth: 0 }}>
      <Box component="span" sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
        <Typography component="span" variant="body2" sx={{ fontWeight: 600 }}>
          {pair.case_id}
        </Typography>
        <IncompleteBadge pair={pair} />
      </Box>
      <Box
        component="span"
        className="tabular-nums"
        sx={{ ...monoTextSx, fontSize: "0.6875rem", color: "text.secondary" }}
      >
        seed {pair.seed} · repetition {pair.repetition}
      </Box>
      <Box
        component="span"
        sx={{
          ...monoTextSx,
          fontSize: "0.625rem",
          color: "text.secondary",
          overflowWrap: "anywhere",
          wordBreak: "break-word",
        }}
      >
        {pair.key}
      </Box>
    </Box>
  );
}

function CounterCell({
  label,
  value,
  hint,
  tone,
  testId,
  sx = [],
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: "fail" | "pass" | "review" | "error";
  testId?: string;
  sx?: SxProps<Theme>;
}) {
  const numericValue = Number.parseInt(value, 10);
  const isZero = Number.isFinite(numericValue) && numericValue === 0;
  const color = tone && !isZero ? semanticToneColor(tone) : "var(--cb-palette-text-primary)";
  return (
    <Box
      data-testid={testId}
      sx={[
        (theme: Theme) => ({
          borderRadius: "12px",
          border: "1px solid #E5DFD3",
          backgroundColor: "#F0ECE3",
          boxShadow: "inset 0 1px 2px rgba(32, 30, 27, 0.05)",
          px: 1.25,
          py: 1,
          minWidth: 0,
          ...theme.applyStyles("dark", {
            borderColor: "#1F1F23",
            backgroundColor: "#070708",
            boxShadow: "inset 0 1px 3px rgba(0, 0, 0, 0.55)",
          }),
        }),
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      <Typography component="dt" variant="caption" color="text.secondary">
        {label}
      </Typography>
      <Box
        component="dd"
        className="tabular-nums"
        sx={{
          m: 0,
          mt: 0.25,
          fontFamily: monoTextSx.fontFamily,
          fontSize: "1rem",
          fontWeight: 600,
          color,
        }}
      >
        {value}
      </Box>
      {hint ? (
        <Box
          component="dd"
          className="tabular-nums"
          sx={{
            m: 0,
            mt: 0.25,
            fontFamily: monoTextSx.fontFamily,
            fontSize: "0.625rem",
            color: "text.secondary",
          }}
        >
          {hint}
        </Box>
      ) : null}
    </Box>
  );
}

interface ChartSeries {
  label: string;
  data: number[];
  color: string;
}

const CHART_BASELINE_COLOR = "var(--cb-chart-baseline, #F6B485)";
const CHART_CANDIDATE_COLOR = "var(--cb-chart-candidate, #CB3C12)";

function ResponsiveBarChart({
  categories,
  series,
  height,
}: {
  categories: string[];
  series: ChartSeries[];
  height: number;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(460);

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const measure = () => {
      const measured = element.clientWidth;
      if (measured > 0) {
        setWidth(Math.max(220, Math.floor(measured)));
      }
    };
    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(element);
    }
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  return (
    <Box ref={containerRef} sx={{ width: "100%", minWidth: 0 }}>
      <BarChart
        width={width}
        height={height}
        skipAnimation
        series={series.map((entry) => ({
          type: "bar" as const,
          label: entry.label,
          data: entry.data,
          color: entry.color,
        }))}
        xAxis={[{ scaleType: "band", data: categories, id: "counts" }]}
        yAxis={[{ tickMinStep: 1 }]}
        hideLegend={false}
        grid={{ horizontal: true }}
        sx={{
          "& .MuiChartsAxis-tickLabel": { fontSize: 11 },
          "& .MuiChartsLegend-label": { fontSize: 11 },
          "& .MuiBarElement-root": { rx: 3 },
        }}
      />
    </Box>
  );
}

function verdictCountsForBuild(
  run: LoadedRun,
  comparison: ComparisonResult,
  buildId: string,
  side: "baseline" | "candidate",
): number[] {
  const summary = run.run.build_summary[buildId];
  const verdicts = ["Pass", "Fail", "Review", "Error"] as const;
  if (summary) {
    return verdicts.map((verdict) => summary[verdict] ?? 0);
  }
  return verdicts.map(
    (verdict) =>
      comparison.pairs.filter((pair) =>
        side === "baseline"
          ? pair.baselineVerdict === verdict
          : pair.candidateVerdict === verdict,
      ).length,
  );
}

function mutationCountsForSide(
  comparison: ComparisonResult,
  side: "baseline" | "candidate",
): { authorized: number; excludedCompetitor: number } {
  return comparison.pairs.reduce(
    (totals, pair) => {
      const revisions = side === "baseline" ? pair.baselineRevisions : pair.candidateRevisions;
      return {
        authorized: totals.authorized + revisions.authorized,
        excludedCompetitor: totals.excludedCompetitor + revisions.excludedCompetitor,
      };
    },
    { authorized: 0, excludedCompetitor: 0 },
  );
}

export function ReleaseComparison({
  run,
  comparison,
  baselineBuild,
  candidateBuild,
  onBaselineBuildChange,
  onCandidateBuildChange,
  onOpenInspector,
  notes,
  isDesktop,
  personaPreference,
  onPersonaPreferenceChange,
  onOpenStudio,
  loadState = "ready",
}: ReleaseComparisonProps) {
  const [deltaFilter, setDeltaFilter] = useState<DeltaFilter>("All");
  const [search, setSearch] = useState("");
  const [talking, setTalking] = useState(false);
  const [talkPulse, setTalkPulse] = useState(0);
  const shouldReduceMotion = useReducedMotion();
  const persona: PersonaPreference = personaPreference ?? { ...DEFAULT_PERSONA_PREFERENCE };
  const updatePersona = (next: PersonaPreference) => {
    onPersonaPreferenceChange?.(next);
  };
  const visiblePairs = useMemo(
    () => filterPairs(comparison.pairs, { delta: deltaFilter, search }),
    [comparison.pairs, deltaFilter, search],
  );
  const counters = comparison.counters;
  const gate = comparison.gate;
  const incompleteIssues = run.issues.filter((issue) => issue.level === "incomplete");
  const personaExpression = deriveGatePersonaExpression({
    loadState,
    gate: gate.gate,
    risingAverageWithRegression: gate.risingAverageWithRegression,
    fixedCount: counters.fixed,
  });
  const hasActiveFilters = deltaFilter !== "All" || search.trim().length > 0;
  const resetFilters = () => {
    setDeltaFilter("All");
    setSearch("");
  };
  const fixture = run.run.fixture;

  useEffect(() => {
    if (!persona.enabled && talking) setTalking(false);
  }, [persona.enabled, talking]);

  const handleTalk = () => {
    if (talking) {
      setTalking(false);
      return;
    }
    setTalking(true);
    setTalkPulse((current) => current + 1);
  };

  const handleFigureSelect = (figure: FigureName) => {
    setTalking(false);
    updatePersona({ ...persona, figure });
  };

  const heroActivity: Activity = talking ? "speaking" : personaExpression.activity;
  const heroAccent = talking ? null : personaExpression.accent;

  const verdictCategories = ["Pass", "Fail", "Review", "Error"];
  const baselineVerdictData = verdictCountsForBuild(run, comparison, baselineBuild, "baseline");
  const candidateVerdictData = verdictCountsForBuild(run, comparison, candidateBuild, "candidate");
  const verdictSeries: ChartSeries[] = [
    { label: "Baseline", data: baselineVerdictData, color: CHART_BASELINE_COLOR },
    { label: "Candidate", data: candidateVerdictData, color: CHART_CANDIDATE_COLOR },
  ];
  const verdictSummary = `Verdict Breakdown. Baseline: ${verdictCategories
    .map((category, index) => `${category} ${baselineVerdictData[index]}`)
    .join(", ")}. Candidate: ${verdictCategories
    .map((category, index) => `${category} ${candidateVerdictData[index]}`)
    .join(", ")}.`;

  const baselineMutations = mutationCountsForSide(comparison, "baseline");
  const candidateMutations = mutationCountsForSide(comparison, "candidate");
  const mutationCategories = ["Authorized", "Excluded Competitor"];
  const mutationSeries: ChartSeries[] = [
    {
      label: "Baseline",
      data: [baselineMutations.authorized, baselineMutations.excludedCompetitor],
      color: CHART_BASELINE_COLOR,
    },
    {
      label: "Candidate",
      data: [candidateMutations.authorized, candidateMutations.excludedCompetitor],
      color: CHART_CANDIDATE_COLOR,
    },
  ];
  const mutationSummary = `Booking Ledger Mutations. Baseline: Authorized ${baselineMutations.authorized}, Excluded Competitor ${baselineMutations.excludedCompetitor}. Candidate: Authorized ${candidateMutations.authorized}, Excluded Competitor ${candidateMutations.excludedCompetitor}.`;

  return (
    <Box sx={{ display: "grid", gap: 2, minWidth: 0 }}>
      <Box
        component="section"
        aria-label="Evidence provenance"
        data-testid="provenance-banner"
        sx={(theme) => ({
          borderRadius: "14px",
          border: "1px solid var(--cb-palette-divider)",
          backgroundColor: "var(--cb-palette-background-paper)",
          boxShadow:
            "0 4px 16px -10px rgba(32, 30, 27, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.9)",
          px: 2,
          py: 1.25,
          minWidth: 0,
          ...theme.applyStyles("dark", {
            backgroundColor: "#0D0D0F",
            backgroundImage: "none",
            borderColor: "rgba(255, 255, 255, 0.09)",
            boxShadow:
              "0 6px 20px -14px rgba(0, 0, 0, 0.85), inset 0 1px 0 rgba(255, 255, 255, 0.04)",
          }),
        })}
      >
        <Box
          sx={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            columnGap: 2,
            rowGap: 1,
            fontSize: "0.75rem",
          }}
        >
          <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.75, minWidth: 0 }}>
            <Box component="span" sx={{ color: "text.secondary" }}>
              source_sha
            </Box>
            <Box
              component="span"
              title={run.run.source_sha ?? "Not recorded"}
              sx={{
                fontFamily: monoTextSx.fontFamily,
                color: "text.primary",
                maxWidth: 220,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {run.run.source_sha ?? "Not recorded"}
            </Box>
          </Box>
          <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.75 }}>
            <Box component="span" sx={{ color: "text.secondary" }}>
              mode
            </Box>
            <Box component="span" sx={{ fontFamily: monoTextSx.fontFamily, color: "text.primary" }}>
              {run.run.mode}
            </Box>
          </Box>
          <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.75 }}>
            <Box component="span" sx={{ color: "text.secondary" }}>
              synthetic
            </Box>
            <Box component="span" sx={{ fontFamily: monoTextSx.fontFamily, color: "text.primary" }}>
              {String(run.run.synthetic)}
            </Box>
          </Box>
          <Box component="span" sx={{ display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
            <Box component="span" sx={{ color: "text.secondary" }}>
              conversation_evidence
            </Box>
            <Chip
              label={fixture.conversation_evidence}
              sx={{
                ...semanticChipSx(conversationProvenanceTone(fixture.conversation_evidence)),
                fontFamily: monoTextSx.fontFamily,
                fontSize: "0.625rem",
              }}
            />
            <Box
              component="span"
              sx={{
                position: "absolute",
                width: "1px",
                height: "1px",
                padding: 0,
                margin: "-1px",
                overflow: "hidden",
                clip: "rect(0, 0, 0, 0)",
                whiteSpace: "nowrap",
                border: 0,
              }}
            >
              {provenanceShortLabel(fixture.conversation_evidence)}
            </Box>
          </Box>
          <Chip
            data-testid="voice-evidence-badge"
            label={fixture.voice_evidence ? "Voice evidence" : "Not voice evidence"}
            sx={semanticChipSx(fixture.voice_evidence ? "prov-live" : "neutral", !fixture.voice_evidence)}
          />
          <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.75 }}>
            <Box component="span" sx={{ color: "text.secondary" }}>
              evaluator_version
            </Box>
            <Box component="span" sx={{ fontFamily: monoTextSx.fontFamily, color: "text.primary" }}>
              {run.run.evaluator_version}
            </Box>
          </Box>
          <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.75 }}>
            <Box component="span" sx={{ color: "text.secondary" }}>
              loaded source
            </Box>
            <Box component="span" sx={{ color: "text.primary" }}>
              {run.source.label}
            </Box>
          </Box>
        </Box>
      </Box>

      {incompleteIssues.length > 0 ? (
        <Box
          component="section"
          aria-label="Incomplete artifacts"
          data-testid="incomplete-notice"
          sx={{
            ...semanticSurfaceSx("review"),
            borderRadius: "14px",
            border: "1px solid",
            px: 2,
            py: 1.25,
            fontSize: "0.75rem",
          }}
        >
          <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1 }}>
            <WarningAmberRoundedIcon aria-hidden="true" sx={{ fontSize: 16, mt: 0.25, flexShrink: 0 }} />
            <Box sx={{ minWidth: 0 }}>
              <Typography variant="body2" component="p" sx={{ fontWeight: 600 }}>
                Incomplete evidence: {incompleteIssues.length} artifact issue
                {incompleteIssues.length === 1 ? "" : "s"} — partial runs stay visible and hold
                clearance.
              </Typography>
              <Box component="details" sx={{ mt: 0.5 }}>
                <Box
                  component="summary"
                  sx={{
                    cursor: "pointer",
                    textDecoration: "underline",
                    textUnderlineOffset: 2,
                    "&:focus-visible": {
                      outline: "2px solid var(--cb-palette-focusRing-main)",
                      outlineOffset: 2,
                    },
                  }}
                >
                  Show incomplete issue details
                </Box>
                <Box component="ul" sx={{ mt: 0.75, mb: 0, pl: 2, display: "grid", gap: 0.25, listStyle: "disc" }}>
                  {incompleteIssues.map((issue, index) => (
                    <li key={`${issue.file}-${issue.path}-${index}`} style={{ overflowWrap: "anywhere" }}>
                      <Box component="span" sx={{ fontFamily: monoTextSx.fontFamily }}>
                        {issue.file}
                      </Box>
                      {issue.path ? (
                        <>
                          {" "}
                          <Box component="span" sx={{ fontFamily: monoTextSx.fontFamily }}>
                            ({issue.path})
                          </Box>
                        </>
                      ) : null}
                      : {issue.message}
                    </li>
                  ))}
                </Box>
              </Box>
            </Box>
          </Box>
        </Box>
      ) : null}

      <Grid container spacing={2}>
        <Grid size={{ xs: 12, lg: 8 }}>
          <Card
            data-testid="release-gate-card"
            sx={{
              position: "relative",
              height: "100%",
              overflow: "hidden",
            }}
          >
            {gate.gate !== "CLEAR" && !shouldReduceMotion ? (
              <Box
                aria-hidden="true"
                data-motion-beam="true"
                sx={{
                  pointerEvents: "none",
                  position: "absolute",
                  inset: 0,
                  borderRadius: "16px",
                  padding: "1px",
                  background:
                    gate.gate === "BLOCK"
                      ? "linear-gradient(90deg, transparent, var(--cb-palette-fail-main), transparent)"
                      : "linear-gradient(90deg, transparent, var(--cb-palette-review-main), transparent)",
                  backgroundSize: "200% 100%",
                  animation: "cb-border-beam 8s linear infinite",
                  mask: "linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0)",
                  WebkitMask: "linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0)",
                  maskComposite: "exclude",
                  WebkitMaskComposite: "xor",
                }}
              />
            ) : null}
            <CardContent sx={{ position: "relative", zIndex: 1, display: "grid", gap: 1.5 }}>
              <Box
                sx={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: 1.5,
                }}
              >
                <Box sx={{ minWidth: 0 }}>
                  <Typography variant="overline" color="text.secondary" sx={{ display: "block" }}>
                    Derived release gate
                  </Typography>
                  <Box sx={{ mt: 0.75, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
                    <Box
                      component="span"
                      data-testid="release-gate-badge"
                      sx={{
                        ...semanticSurfaceSx(gateTone(gate.gate)),
                        display: "inline-flex",
                        alignItems: "center",
                        minHeight: 34,
                        px: 1.75,
                        borderRadius: "999px",
                        border: "1.5px solid",
                        boxShadow: "inset 0 1px 0 rgba(255, 255, 255, 0.35)",
                        fontSize: "1rem",
                        fontWeight: 700,
                        letterSpacing: "0.05em",
                      }}
                    >
                      {gate.gate}
                    </Box>
                    <Typography
                      component="span"
                      data-testid="derived-policy-label"
                      variant="caption"
                      color="text.secondary"
                      sx={{ fontWeight: 600 }}
                    >
                      {DERIVED_POLICY_LABEL}
                    </Typography>
                  </Box>
                </Box>
                <Box
                  sx={{
                    minWidth: 0,
                    fontSize: "0.75rem",
                    color: "text.secondary",
                    textAlign: { xs: "left", sm: "right" },
                  }}
                >
                  <span>
                    Baseline build{" "}
                    <Box
                      component="span"
                      sx={{ fontFamily: monoTextSx.fontFamily, fontWeight: 500, color: "text.primary" }}
                    >
                      {comparison.baselineBuild}
                    </Box>
                  </span>
                  <span aria-hidden="true"> → </span>
                  <span>
                    Candidate build{" "}
                    <Box
                      component="span"
                      sx={{ fontFamily: monoTextSx.fontFamily, fontWeight: 500, color: "text.primary" }}
                    >
                      {comparison.candidateBuild}
                    </Box>
                  </span>
                </Box>
              </Box>

              {gate.risingAverageWithRegression && gate.risingAverageMessage ? (
                <Box
                  role="alert"
                  data-testid="rising-average-warning"
                  sx={{
                    ...semanticSurfaceSx("fail"),
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 1,
                    borderRadius: "12px",
                    border: "1px solid",
                    px: 1.5,
                    py: 1.25,
                    fontSize: "0.8125rem",
                  }}
                >
                  <WarningAmberRoundedIcon aria-hidden="true" sx={{ fontSize: 17, mt: 0.25, flexShrink: 0 }} />
                  <Typography variant="body2" component="p" sx={{ fontWeight: 600 }}>
                    {gate.risingAverageMessage}
                  </Typography>
                </Box>
              ) : null}

              <Box
                component="dl"
                data-testid="gate-counters"
                sx={{
                  m: 0,
                  display: "grid",
                  gridTemplateColumns: {
                    xs: "repeat(2, minmax(0, 1fr))",
                    sm: "repeat(4, minmax(0, 1fr))",
                    xl: "repeat(7, minmax(0, 1fr))",
                  },
                  gap: 1,
                }}
              >
                <CounterCell
                  label="Regressed"
                  value={String(counters.regressed)}
                  tone={counters.regressed > 0 ? "fail" : undefined}
                  testId="counter-regressed"
                />
                <CounterCell
                  label="Persistent Fail"
                  value={String(counters.persistentFail)}
                  tone={counters.persistentFail > 0 ? "fail" : undefined}
                  testId="counter-persistent-fail"
                />
                <CounterCell
                  label="Fixed"
                  value={String(counters.fixed)}
                  tone={counters.fixed > 0 ? "pass" : undefined}
                  testId="counter-fixed"
                />
                <CounterCell
                  label="Review"
                  value={String(counters.review)}
                  tone={counters.review > 0 ? "review" : undefined}
                  testId="counter-review"
                />
                <CounterCell
                  label="Error"
                  value={String(counters.error)}
                  tone={counters.error > 0 ? "error" : undefined}
                  testId="counter-error"
                />
                <CounterCell
                  label="Missing Pair"
                  value={String(counters.missingPair)}
                  tone={counters.missingPair > 0 ? "review" : undefined}
                  testId="counter-missing-pair"
                />
                <CounterCell
                  label="Passed / Scheduled"
                  value={`${counters.candidatePassCount}/${counters.scheduled}`}
                  hint={`baseline ${counters.baselinePassCount}/${counters.scheduled} → candidate ${counters.candidatePassCount}/${counters.scheduled}`}
                  tone={gate.gate === "CLEAR" ? "pass" : undefined}
                  testId="counter-passed-scheduled"
                  sx={{ gridColumn: { xs: "1 / -1", sm: "span 2", xl: "auto" } }}
                />
              </Box>

              <Typography variant="caption" color="text.secondary" component="p" sx={{ m: 0 }}>
                <Box component="strong" sx={{ color: "text.primary" }}>
                  Why {gate.gate}:
                </Box>{" "}
                {gate.reasons.join("; ")}. Saved evaluator verdicts and findings are shown verbatim;
                only pair-level delta classifications and this derived policy view are computed here.
                {counters.incomplete > 0 ? (
                  <>
                    {" "}
                    Incomplete pairs:{" "}
                    <Box component="span" sx={{ fontFamily: monoTextSx.fontFamily }}>
                      {counters.incomplete}
                    </Box>
                    .
                  </>
                ) : null}
              </Typography>
            </CardContent>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, lg: 4 }}>
          <Card data-testid="gate-persona-hero" sx={{ height: "100%", overflow: "hidden" }}>
            <Box
              data-testid="gate-persona-stage"
              sx={(theme) => ({
                position: "relative",
                height: { xs: 180, md: 220 },
                backgroundColor: "#ECE6DA",
                backgroundImage:
                  "radial-gradient(circle at 50% 44%, rgba(255, 255, 255, 0.45) 0%, rgba(255, 255, 255, 0) 56%)",
                borderBottom: "1px solid #DDD6C9",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                overflow: "hidden",
                color: "#201E1B",
                "--cb-palette-focusRing-main": "#C2350E",
                "--cb-palette-focusRing-bg": "#FDECE5",
                ...theme.applyStyles("dark", {
                  backgroundColor: "#050506",
                  backgroundImage:
                    "radial-gradient(circle at 50% 44%, rgba(255, 255, 255, 0.055) 0%, rgba(255, 255, 255, 0) 56%)",
                  borderBottomColor: "#1F1F23",
                  color: "#F7F5F0",
                  "--cb-palette-focusRing-main": "#FFB88C",
                  "--cb-palette-focusRing-bg": "#2A1912",
                }),
              })}
            >
              {persona.enabled ? (
                <AgentPersona
                  testId="gate-persona"
                  figure={persona.figure}
                  tint={persona.tint}
                  feeling={personaExpression.feeling}
                  activity={heroActivity}
                  accent={heroAccent}
                  framing="bust"
                  followPointer
                  target={null}
                  talkNonce={talkPulse}
                  label={`${PERSONA_FIGURE_LABELS[persona.figure]} persona`}
                  sx={{
                    position: "absolute",
                    inset: 0,
                    zIndex: 1,
                    width: "100%",
                    height: "100%",
                    border: "none",
                    borderRadius: 0,
                    backgroundColor: "transparent",
                  }}
                />
              ) : (
                <Typography
                  variant="caption"
                  sx={{ position: "relative", zIndex: 1, color: "var(--cb-palette-text-secondary)" }}
                >
                  Persona hidden
                </Typography>
              )}
            </Box>
            <CardContent sx={{ display: "grid", gap: 1 }}>
              <Box sx={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 1 }}>
                <Typography
                  component="h2"
                  variant="h3"
                  data-testid="gate-persona-nameplate"
                  sx={{
                    fontWeight: 700,
                    letterSpacing: "0.1em",
                    textTransform: "uppercase",
                  }}
                >
                  {PERSONA_FIGURE_LABELS[persona.figure]}
                </Typography>
                <Chip
                  label={heroActivity === "speaking" ? "Live Talk" : "Saved verdicts"}
                  sx={semanticChipSx(heroActivity === "speaking" ? "prov-scripted" : "neutral")}
                />
              </Box>
              <Typography variant="body2" color="text.secondary" data-testid="gate-persona-readout">
                {PERSONA_FEELING_LABELS[personaExpression.feeling]} ·{" "}
                {PERSONA_ACTIVITY_LABELS[heroActivity]}
              </Typography>
              {persona.enabled ? (
                <Typography variant="caption" color="text.secondary" data-testid="persona-caption">
                  Reflects saved verdicts only
                </Typography>
              ) : null}

              <Box
                role="group"
                aria-label="Quick persona picker"
                data-testid="gate-persona-picker"
                sx={{
                  display: "grid",
                  gridTemplateColumns: "repeat(7, minmax(0, 1fr))",
                  gap: 0.5,
                }}
              >
                {PERSONA_FIGURE_OPTIONS.map((option) => {
                  const selected = option.figure === persona.figure;
                  return (
                    <Box
                      key={option.figure}
                      component="button"
                      type="button"
                      aria-label={`Select ${option.label} figure`}
                      aria-pressed={selected}
                      title={option.label}
                      onClick={() => handleFigureSelect(option.figure)}
                      sx={(theme) => ({
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        width: "100%",
                        aspectRatio: "1 / 1",
                        p: 0,
                        minWidth: 0,
                        overflow: "hidden",
                        cursor: "pointer",
                        borderRadius: "10px",
                        border: "1px solid #DDD6C9",
                        backgroundColor: "#F2EDE2",
                        color: "#201E1B",
                        transition: "border-color 140ms ease, box-shadow 140ms ease",
                        "&:hover": { borderColor: "#CB3C12" },
                        "&:focus-visible": {
                          outline: "2px solid var(--cb-palette-focusRing-main, #C2350E)",
                          outlineOffset: 2,
                        },
                        ...(selected && {
                          borderColor: "#CB3C12",
                          boxShadow: "0 0 0 1.5px rgba(203, 60, 18, 0.25)",
                          "&:hover": { borderColor: "#CB3C12" },
                        }),
                        ...theme.applyStyles("dark", {
                          borderColor: "#1F1F23",
                          backgroundColor: "#0A0A0C",
                          color: "#F7F5F0",
                          "&:hover": { borderColor: "#FFB88C" },
                          ...(selected && {
                            borderColor: "#FFB88C",
                            boxShadow: "0 0 0 1.5px rgba(255, 184, 140, 0.28)",
                            "&:hover": { borderColor: "#FFB88C" },
                          }),
                        }),
                        "@media (prefers-reduced-motion: reduce)": { transition: "none" },
                      })}
                    >
                      <PersonaGlyph
                        figure={option.figure}
                        tint={persona.tint}
                        feeling={personaExpression.feeling}
                        active={selected}
                        decorative
                      />
                    </Box>
                  );
                })}
              </Box>

              <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
                <TactileButton
                  tone="violet"
                  glow
                  size="sm"
                  pill
                  startIcon={<GraphicEqRoundedIcon aria-hidden="true" sx={{ fontSize: 16 }} />}
                  data-testid="gate-persona-talk"
                  aria-pressed={talking}
                  onClick={handleTalk}
                >
                  Talk
                </TactileButton>
                <TactileButton
                  tone="neutral"
                  size="sm"
                  pill
                  data-testid="open-visi-studio"
                  onClick={() => onOpenStudio?.()}
                >
                  Open Visi Studio
                </TactileButton>
                <TactileButton
                  tone="neutral"
                  size="sm"
                  pill
                  data-testid="persona-toggle"
                  aria-pressed={persona.enabled}
                  onClick={() => updatePersona({ ...persona, enabled: !persona.enabled })}
                >
                  {persona.enabled ? "Hide persona" : "Show persona"}
                </TactileButton>
              </Box>
            </CardContent>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, md: 6 }}>
          <Card data-testid="verdict-breakdown-card" sx={{ height: "100%" }}>
            <CardContent sx={{ display: "grid", gap: 0.75 }}>
              <Typography component="h3" variant="h4" sx={{ fontWeight: 600 }}>
                Verdict Breakdown
              </Typography>
              <Typography variant="caption" color="text.secondary">
                Exact saved verdict counts · Baseline ({baselineBuild}) vs Candidate (
                {candidateBuild})
              </Typography>
              <Box
                data-testid="verdict-breakdown-chart"
                role="img"
                aria-label={verdictSummary}
                sx={{ mt: 0.5, minWidth: 0 }}
              >
                <ResponsiveBarChart
                  categories={verdictCategories}
                  series={verdictSeries}
                  height={190}
                />
              </Box>
              <Box
                data-testid="verdict-breakdown-counts"
                sx={{ display: "grid", gap: 0.25, fontSize: "0.6875rem", color: "text.secondary" }}
              >
                <Box component="span" className="tabular-nums" sx={{ fontFamily: monoTextSx.fontFamily }}>
                  Baseline:{" "}
                  {verdictCategories
                    .map((category, index) => `${category} ${baselineVerdictData[index]}`)
                    .join(" · ")}
                </Box>
                <Box component="span" className="tabular-nums" sx={{ fontFamily: monoTextSx.fontFamily }}>
                  Candidate:{" "}
                  {verdictCategories
                    .map((category, index) => `${category} ${candidateVerdictData[index]}`)
                    .join(" · ")}
                </Box>
              </Box>
            </CardContent>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, md: 6 }}>
          <Card data-testid="booking-ledger-card" sx={{ height: "100%" }}>
            <CardContent sx={{ display: "grid", gap: 0.75 }}>
              <Typography component="h3" variant="h4" sx={{ fontWeight: 600 }}>
                Booking Ledger Mutations
              </Typography>
              <Typography variant="caption" color="text.secondary">
                Authorized caller commits vs excluded competitor writes · Baseline vs Candidate
              </Typography>
              <Box
                data-testid="booking-ledger-chart"
                role="img"
                aria-label={mutationSummary}
                sx={{ mt: 0.5, minWidth: 0 }}
              >
                <ResponsiveBarChart
                  categories={mutationCategories}
                  series={mutationSeries}
                  height={190}
                />
              </Box>
              <Box
                data-testid="booking-ledger-counts"
                sx={{ display: "grid", gap: 0.25, fontSize: "0.6875rem", color: "text.secondary" }}
              >
                <Box component="span" className="tabular-nums" sx={{ fontFamily: monoTextSx.fontFamily }}>
                  Baseline: Authorized {baselineMutations.authorized} · Excluded competitor{" "}
                  {baselineMutations.excludedCompetitor}
                </Box>
                <Box component="span" className="tabular-nums" sx={{ fontFamily: monoTextSx.fontFamily }}>
                  Candidate: Authorized {candidateMutations.authorized} · Excluded competitor{" "}
                  {candidateMutations.excludedCompetitor}
                </Box>
              </Box>
            </CardContent>
          </Card>
        </Grid>

        <Grid size={{ xs: 12 }}>
          <Box
            component="section"
            aria-label="Comparison controls"
            sx={(theme) => ({
              borderRadius: "14px",
              border: "1px solid var(--cb-palette-divider)",
              backgroundColor: "var(--cb-palette-background-paper)",
              boxShadow:
                "0 6px 18px -12px rgba(32, 30, 27, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.9)",
              p: 1.5,
              ...theme.applyStyles("dark", {
                backgroundColor: "#0D0D0F",
                backgroundImage: "none",
                borderColor: "rgba(255, 255, 255, 0.09)",
                boxShadow:
                  "0 8px 22px -14px rgba(0, 0, 0, 0.85), inset 0 1px 0 rgba(255, 255, 255, 0.04)",
              }),
            })}
          >
            <Grid container spacing={1.5} sx={{ alignItems: "flex-end" }}>
              <Grid size={{ xs: 12, sm: 6, lg: 2 }}>
                <FormControl fullWidth size="small">
                  <InputLabel id="baseline-build-label">Baseline build</InputLabel>
                  <Select
                    labelId="baseline-build-label"
                    id="baseline-build-select"
                    SelectDisplayProps={
                      { "data-testid": "baseline-build-select" } as unknown as HTMLAttributes<HTMLDivElement>
                    }
                    label="Baseline build"
                    value={baselineBuild}
                    onChange={(event) => onBaselineBuildChange(String(event.target.value))}
                  >
                    {comparison.buildIds.map((buildId) => (
                      <MenuItem key={buildId} value={buildId}>
                        {buildId}
                      </MenuItem>
                    ))}
                  </Select>
                </FormControl>
              </Grid>
              <Grid size={{ xs: 12, sm: 6, lg: 2 }}>
                <FormControl fullWidth size="small">
                  <InputLabel id="candidate-build-label">Candidate build</InputLabel>
                  <Select
                    labelId="candidate-build-label"
                    id="candidate-build-select"
                    SelectDisplayProps={
                      { "data-testid": "candidate-build-select" } as unknown as HTMLAttributes<HTMLDivElement>
                    }
                    label="Candidate build"
                    value={candidateBuild}
                    onChange={(event) => onCandidateBuildChange(String(event.target.value))}
                  >
                    {comparison.buildIds.map((buildId) => (
                      <MenuItem key={buildId} value={buildId}>
                        {buildId}
                      </MenuItem>
                    ))}
                  </Select>
                </FormControl>
              </Grid>
              <Grid size={{ xs: 12, sm: 6, lg: 2 }}>
                <FormControl fullWidth size="small">
                  <InputLabel id="delta-filter-label">Delta filter</InputLabel>
                  <Select
                    labelId="delta-filter-label"
                    id="delta-filter-select"
                    SelectDisplayProps={
                      { "data-testid": "delta-filter-select" } as unknown as HTMLAttributes<HTMLDivElement>
                    }
                    label="Delta filter"
                    value={deltaFilter}
                    onChange={(event) => setDeltaFilter(event.target.value as DeltaFilter)}
                  >
                    {DELTA_FILTERS.map((filter) => (
                      <MenuItem key={filter} value={filter}>
                        {filter}
                      </MenuItem>
                    ))}
                  </Select>
                </FormControl>
              </Grid>
              <Grid size={{ xs: 12, sm: 6, lg: 4 }}>
                <TextField
                  id="comparison-search"
                  type="search"
                  size="small"
                  fullWidth
                  label="Search case_id or rule_id"
                  value={search}
                  onChange={(event) => setSearch(event.currentTarget.value)}
                  placeholder="e.g. slot-lost or false_confirmation"
                  slotProps={{
                    input: {
                      startAdornment: (
                        <InputAdornment position="start">
                          <SearchRoundedIcon aria-hidden="true" sx={{ fontSize: 16 }} />
                        </InputAdornment>
                      ),
                    },
                  }}
                />
              </Grid>
              <Grid size={{ xs: 12, lg: 2 }}>
                <Box
                  sx={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: { xs: "flex-start", lg: "flex-end" },
                    gap: 1,
                    minHeight: 36,
                  }}
                >
                  <Box
                    component="span"
                    data-testid="visible-pair-count"
                    className="tabular-nums"
                    sx={{
                      fontFamily: monoTextSx.fontFamily,
                      fontSize: "0.6875rem",
                      color: "text.secondary",
                    }}
                  >
                    {visiblePairs.length} / {comparison.pairs.length} pair
                    {comparison.pairs.length === 1 ? "" : "s"}
                  </Box>
                  {hasActiveFilters && visiblePairs.length > 0 ? (
                    <Button
                      type="button"
                      variant="outlined"
                      size="small"
                      startIcon={<RestartAltRoundedIcon aria-hidden="true" />}
                      onClick={resetFilters}
                    >
                      Reset Filters
                    </Button>
                  ) : null}
                </Box>
              </Grid>
            </Grid>
          </Box>
        </Grid>

        <Grid size={{ xs: 12 }}>
          {comparison.pairs.length === 0 ? (
            <Card
              data-testid="empty-pairs-state"
              sx={{ borderStyle: "dashed", py: 1 }}
            >
              <CardContent sx={{ textAlign: "center" }}>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  No paired trials in this run
                </Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                  No attempts matched the selected baseline and candidate builds. Load another
                  saved CallBench run or switch builds.
                </Typography>
              </CardContent>
            </Card>
          ) : visiblePairs.length === 0 ? (
            <Card
              role="status"
              data-testid="empty-filter-state"
              sx={{ borderStyle: "dashed", py: 1 }}
            >
              <CardContent
                sx={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: 1.5,
                  textAlign: "center",
                }}
              >
                <Box>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    No trials match the current filter or search
                  </Typography>
                  <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                    Active filters: delta {deltaFilter}
                    {search.trim() ? ` · search “${search.trim()}”` : ""}.
                  </Typography>
                </Box>
                <Button
                  type="button"
                  variant="outlined"
                  size="small"
                  startIcon={<RestartAltRoundedIcon aria-hidden="true" />}
                  onClick={resetFilters}
                >
                  Reset Filters
                </Button>
              </CardContent>
            </Card>
          ) : isDesktop ? (
            <Card data-testid="comparison-table-card" sx={{ overflow: "hidden" }}>
              <TableContainer>
                <Table aria-label="Paired release comparison">
                  <TableHead>
                    <TableRow>
                      <TableCell scope="col">Trial key</TableCell>
                      <TableCell scope="col" sx={{ minWidth: 195 }}>Baseline verdict &amp; rules</TableCell>
                      <TableCell scope="col" sx={{ minWidth: 195 }}>Candidate verdict &amp; rules</TableCell>
                      <TableCell scope="col">Delta</TableCell>
                      <TableCell scope="col">Authorized Revisions (Baseline → Candidate)</TableCell>
                      <TableCell scope="col">Claim audit summary</TableCell>
                      <TableCell scope="col">Notes</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {visiblePairs.map((pair) => (
                      <TableRow
                        key={pair.key}
                        data-trial-key={pair.key}
                        data-delta={pair.delta}
                        tabIndex={0}
                        hover
                        onClick={() => onOpenInspector(pair.key)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            onOpenInspector(pair.key);
                          }
                        }}
                        sx={{
                          cursor: "pointer",
                          "&:focus-visible": {
                            outline: "2px solid var(--cb-palette-focusRing-main)",
                            outlineOffset: -2,
                            backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
                          },
                        }}
                      >
                        <TableCell sx={{ minWidth: 150 }}>
                          <TrialKeyCell pair={pair} />
                        </TableCell>
                        <TableCell sx={{ minWidth: 195 }}>
                          <VerdictCell
                            verdict={pair.baselineVerdict}
                            ruleIds={pair.baselineRuleIds}
                            side="Baseline"
                          />
                        </TableCell>
                        <TableCell sx={{ minWidth: 195 }}>
                          <VerdictCell
                            verdict={pair.candidateVerdict}
                            ruleIds={pair.candidateRuleIds}
                            side="Candidate"
                          />
                        </TableCell>
                        <TableCell sx={{ whiteSpace: "nowrap" }}>
                          <Chip
                            label={pair.delta}
                            sx={semanticChipSx(deltaTone(pair.delta))}
                          />
                        </TableCell>
                        <TableCell>
                          <RevisionCell pair={pair} />
                        </TableCell>
                        <TableCell>
                          <ClaimAuditCell pair={pair} />
                        </TableCell>
                        <TableCell>
                          <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                            <NotesIndicator pair={pair} notes={notes} />
                            <ArrowForwardRoundedIcon
                              aria-hidden="true"
                              sx={{ fontSize: 15, color: "text.secondary" }}
                            />
                          </Box>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            </Card>
          ) : (
            <Box data-testid="comparison-cards" sx={{ display: "grid", gap: 1.5, minWidth: 0 }}>
              {visiblePairs.map((pair) => (
                <Card
                  key={pair.key}
                  role="button"
                  tabIndex={0}
                  data-trial-key={pair.key}
                  data-delta={pair.delta}
                  aria-label={`Inspect trial ${pair.case_id} seed ${pair.seed} repetition ${pair.repetition}`}
                  onClick={() => onOpenInspector(pair.key)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onOpenInspector(pair.key);
                    }
                  }}
                  sx={{
                    display: "grid",
                    gap: 1.5,
                    minWidth: 0,
                    p: 1.5,
                    cursor: "pointer",
                    textAlign: "left",
                    transition: "background-color 120ms ease",
                    "&:hover": { backgroundColor: "var(--cb-palette-surfaceSubtle-main)" },
                    "&:focus-visible": {
                      outline: "2px solid var(--cb-palette-focusRing-main)",
                      outlineOffset: 2,
                    },
                  }}
                >
                  <Box
                    sx={{
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "flex-start",
                      justifyContent: "space-between",
                      gap: 1,
                      minWidth: 0,
                    }}
                  >
                    <TrialKeyCell pair={pair} />
                    <Chip label={pair.delta} sx={semanticChipSx(deltaTone(pair.delta))} />
                  </Box>
                  <Box
                    sx={{
                      display: "grid",
                      gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" },
                      gap: 1,
                      minWidth: 0,
                    }}
                  >
                    <Box
                      data-card-section="baseline"
                      sx={{
                        minWidth: 0,
                        borderRadius: "12px",
                        border: "1px solid var(--cb-palette-divider)",
                        backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
                        boxShadow: "inset 0 1px 2px rgba(32, 30, 27, 0.06)",
                        p: 1,
                      }}
                    >
                      <Typography variant="overline" color="text.secondary" sx={{ display: "block" }}>
                        Baseline
                      </Typography>
                      <Box sx={{ mt: 0.5 }}>
                        <VerdictCell
                          verdict={pair.baselineVerdict}
                          ruleIds={pair.baselineRuleIds}
                          side="Baseline"
                        />
                      </Box>
                    </Box>
                    <Box
                      data-card-section="candidate"
                      sx={{
                        minWidth: 0,
                        borderRadius: "12px",
                        border: "1px solid var(--cb-palette-divider)",
                        backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
                        boxShadow: "inset 0 1px 2px rgba(32, 30, 27, 0.06)",
                        p: 1,
                      }}
                    >
                      <Typography variant="overline" color="text.secondary" sx={{ display: "block" }}>
                        Candidate
                      </Typography>
                      <Box sx={{ mt: 0.5 }}>
                        <VerdictCell
                          verdict={pair.candidateVerdict}
                          ruleIds={pair.candidateRuleIds}
                          side="Candidate"
                        />
                      </Box>
                    </Box>
                  </Box>
                  <Box
                    data-card-section="revisions"
                    sx={{
                      display: "grid",
                      gap: 1,
                      minWidth: 0,
                      borderRadius: "12px",
                      border: "1px solid var(--cb-palette-divider)",
                      backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
                      boxShadow: "inset 0 1px 2px rgba(32, 30, 27, 0.06)",
                      p: 1,
                    }}
                  >
                    <Box sx={{ minWidth: 0 }}>
                      <Typography variant="overline" color="text.secondary" sx={{ display: "block" }}>
                        Authorized Revisions (Baseline → Candidate)
                      </Typography>
                      <Box sx={{ mt: 0.5 }}>
                        <RevisionCell pair={pair} />
                      </Box>
                    </Box>
                    <Box sx={{ minWidth: 0 }}>
                      <Typography variant="overline" color="text.secondary" sx={{ display: "block" }}>
                        Claim audit summary
                      </Typography>
                      <Box sx={{ mt: 0.5 }}>
                        <ClaimAuditCell pair={pair} />
                      </Box>
                    </Box>
                    <Box
                      sx={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 1,
                      }}
                    >
                      <Typography variant="overline" color="text.secondary">
                        Notes
                      </Typography>
                      <NotesIndicator pair={pair} notes={notes} />
                    </Box>
                  </Box>
                  <Box
                    sx={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "flex-end",
                      gap: 0.5,
                      fontSize: "0.6875rem",
                      fontWeight: 600,
                      color: "var(--cb-palette-focusRing-main)",
                    }}
                  >
                    Open Case Inspector
                    <ArrowForwardRoundedIcon aria-hidden="true" sx={{ fontSize: 15 }} />
                  </Box>
                </Card>
              ))}
            </Box>
          )}
        </Grid>
      </Grid>
    </Box>
  );
}
