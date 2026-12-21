import { useEffect, useRef, useState, type RefObject } from "react";
import {
  Box,
  Button,
  Chip,
  Tab,
  Tabs,
  Typography,
  type Theme,
} from "@mui/material";
import ArrowBackRoundedIcon from "@mui/icons-material/ArrowBackRounded";
import ArrowForwardRoundedIcon from "@mui/icons-material/ArrowForwardRounded";
import CloseRoundedIcon from "@mui/icons-material/CloseRounded";
import { AgentPersona } from "@/components/AgentPersona";
import {
  CitationButton,
  CompletenessCheckIcon,
  ConversationLane,
  FindingsClaimsPanel,
  LaneContentByLane,
  LanePanel,
  LedgerLane,
  MissingAttemptNotice,
  SideBySideLaneGrid,
  TransportLane,
  type LaneKind,
} from "@/components/EvidenceViews";
import { ReviewerNotes } from "@/components/ReviewerNotes";
import { attemptRuleIds, hasIncompleteEvidence, type PairedTrial } from "@/lib/comparison";
import { buildRawAttemptJson, eventRowDomId } from "@/lib/evidence";
import type { NotesDocument } from "@/lib/notes";
import {
  DEFAULT_PERSONA_PREFERENCE,
  deriveInspectorPersonaExpression,
  type CitationState,
  type PersonaPreference,
} from "@/lib/persona";
import {
  deltaTone,
  formatNullableNumber,
  formatNullableText,
  monoTextSx,
  semanticChipSx,
  semanticSurfaceSx,
  verdictTone,
} from "@/lib/presentation";
import type { LoadedAttempt } from "@/lib/reader";
import { useReducedMotion } from "@/hooks/useReducedMotion";

type SideMode = "candidate" | "baseline" | "diff";

const NARROW_TABS_SX = (theme: Theme) => ({
  mb: 1.5,
  maxWidth: "100%",
  minHeight: "auto",
  borderBottom: "none",
  "& .MuiTabs-indicator": { display: "none" },
  "& .MuiTabs-list": { flexWrap: "wrap", gap: 0.75 },
  "& .MuiTab-root": {
    minHeight: 32,
    minWidth: 0,
    px: 1.5,
    py: 0.5,
    borderRadius: "999px",
    border: "1px solid var(--cb-palette-divider)",
    backgroundColor: "var(--cb-palette-background-paper)",
    color: "var(--cb-palette-text-secondary)",
    fontSize: "0.75rem",
    textTransform: "none",
    "&.Mui-selected": {
      borderColor: "rgba(203, 60, 18, 0.55)",
      backgroundColor: "var(--cb-palette-primary-bg, #FDECE5)",
      color: "var(--cb-palette-primary-dark, #9A2B0C)",
      fontWeight: 600,
    },
    ...theme.applyStyles("dark", {
      "&.Mui-selected": {
        borderColor: "rgba(255, 184, 140, 0.45)",
        backgroundColor: "rgba(217, 72, 26, 0.22)",
        color: "#FFD5B8",
      },
    }),
  },
});

export interface CaseInspectorProps {
  pair: PairedTrial;
  notes: NotesDocument;
  onNotesChange: (doc: NotesDocument) => void;
  storageWarning: string | null;
  variant: "sheet" | "page";
  isDesktop: boolean;
  onClose: () => void;
  personaPreference?: PersonaPreference;
}

function CompletenessBar({
  attempt,
  label,
}: {
  attempt: LoadedAttempt | null;
  label: string;
}) {
  if (!attempt) {
    return (
      <Box
        sx={{
          ...semanticSurfaceSx("review"),
          borderRadius: "12px",
          border: "1px dashed",
          px: 1.5,
          py: 1,
          fontSize: "0.75rem",
        }}
      >
        {label} attempt is missing for this trial key.
      </Box>
    );
  }
  const manifest = attempt.manifest;
  const values: Array<{ key: string; value: boolean | undefined; display: string }> = [
    {
      key: "conversation",
      value: manifest?.evidence_completeness?.conversation,
      display:
        manifest?.evidence_completeness?.conversation === true
          ? "true"
          : manifest?.evidence_completeness?.conversation === false
            ? "false"
            : "missing",
    },
    {
      key: "transport",
      value: manifest?.evidence_completeness?.transport,
      display:
        manifest?.evidence_completeness?.transport === true
          ? "true"
          : manifest?.evidence_completeness?.transport === false
            ? "false"
            : "missing",
    },
    {
      key: "calendar",
      value: manifest?.evidence_completeness?.calendar,
      display:
        manifest?.evidence_completeness?.calendar === true
          ? "true"
          : manifest?.evidence_completeness?.calendar === false
            ? "false"
            : "missing",
    },
    {
      key: "attempt_completed",
      value: manifest ? manifest.attempt_completed : undefined,
      display: manifest ? String(manifest.attempt_completed) : "missing",
    },
  ];
  const allComplete = values.every((item) => item.value === true);
  return (
    <Box
      data-testid="completeness-bar"
      sx={{
        borderRadius: "14px",
        border: "1px solid var(--cb-palette-divider)",
        backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
        px: 1.5,
        py: 1.25,
        minWidth: 0,
      }}
    >
      <Box
        sx={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 1,
        }}
      >
        <Typography component="h3" variant="subtitle2" sx={{ fontWeight: 600 }}>
          Evidence completeness{" "}
          <Box component="span" sx={{ ...monoTextSx, fontWeight: 400, color: "text.secondary" }}>
            {label}
          </Box>
        </Typography>
        <Box
          component="span"
          sx={{
            ...monoTextSx,
            fontSize: "0.6875rem",
            color: "text.secondary",
            overflow: "hidden",
            textOverflow: "ellipsis",
            maxWidth: "100%",
          }}
        >
          {attempt.attempt_id}
        </Box>
      </Box>
      <Box sx={{ mt: 1, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
        {values.map((item) => (
          <Box
            key={item.key}
            component="span"
            data-completeness-source={item.key}
            data-completeness-state={item.display}
            sx={{ display: "inline-flex", alignItems: "center", gap: 0.75 }}
          >
            <Box
              component="span"
              sx={{ ...monoTextSx, fontSize: "0.6875rem", color: "text.secondary" }}
            >
              {item.key}
            </Box>
            <Chip
              icon={<CompletenessCheckIcon ok={item.value === true} />}
              label={item.display}
              sx={{
                ...semanticChipSx(item.value === true ? "pass" : "review", item.value !== true),
                gap: 0.5,
                fontFamily: monoTextSx.fontFamily,
                fontSize: "0.625rem",
                "& .MuiChip-icon": { ml: 0.75, mr: -0.25, color: "inherit" },
              }}
            />
          </Box>
        ))}
        {!attempt.traceAvailable ? (
          <Chip label="trace unavailable" sx={semanticChipSx("review", true)} />
        ) : null}
        {!attempt.findingsAvailable ? (
          <Chip label="findings missing" sx={semanticChipSx("review", true)} />
        ) : null}
        {!attempt.claimsAvailable ? (
          <Chip label="claims missing" sx={semanticChipSx("review", true)} />
        ) : null}
        {!attempt.auditAvailable ? (
          <Chip label="audit missing" sx={semanticChipSx("review", true)} />
        ) : null}
      </Box>
      {!allComplete ? (
        <Typography
          variant="caption"
          sx={{ display: "block", mt: 1, color: "var(--cb-palette-review-main)" }}
        >
          Missing or incomplete evidence prevents clearance (Review / HOLD); the evaluator verdict
          and derived gate stay authoritative.
        </Typography>
      ) : null}
    </Box>
  );
}

function RuntimeUsagePanel({ attempt, label }: { attempt: LoadedAttempt; label: string }) {
  const manifest = attempt.manifest;
  if (!manifest || manifest.assistant_mode !== "live_text") return null;
  const runtime = manifest.runtime ?? {};
  const usage = manifest.usage ?? {};
  const rows: Array<{ label: string; value: string }> = [];
  if (runtime.provider_id) {
    rows.push({ label: "provider_id", value: runtime.provider_id });
  }
  rows.push(
    { label: "adapter_id", value: formatNullableText(manifest.adapter_id) },
    { label: "model_id", value: formatNullableText(manifest.model_id) },
    { label: "prompt_version", value: formatNullableText(manifest.prompt_version) },
    { label: "runtime.error_kind", value: formatNullableText(runtime.error_kind) },
    { label: "elapsed_ms", value: formatNullableNumber(runtime.elapsed_ms) },
    {
      label: "turns_used / max_turns",
      value: `${formatNullableNumber(runtime.turns_used)} / ${formatNullableNumber(runtime.max_turns)}`,
    },
    {
      label: "tool_calls_used / max_tool_calls",
      value: `${formatNullableNumber(runtime.tool_calls_used)} / ${formatNullableNumber(runtime.max_tool_calls)}`,
    },
    { label: "usage.prompt_tokens", value: formatNullableNumber(usage.prompt_tokens) },
    { label: "usage.completion_tokens", value: formatNullableNumber(usage.completion_tokens) },
    { label: "usage.total_tokens", value: formatNullableNumber(usage.total_tokens) },
    { label: "usage.source", value: formatNullableText(usage.source) },
    { label: "usage.reported_turns", value: formatNullableNumber(usage.reported_turns) },
  );
  return (
    <Box
      component="section"
      aria-label="Live runtime and usage"
      data-testid="live-runtime-usage"
      sx={{
        borderRadius: "14px",
        border: "1px solid",
        borderColor: "rgb(var(--cb-palette-prov-live-mainChannel) / 0.4)",
        backgroundColor: "var(--cb-palette-prov-live-bg)",
        px: 1.5,
        py: 1.5,
        minWidth: 0,
      }}
    >
      <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
        <Typography component="h3" variant="subtitle2" sx={{ fontWeight: 600 }}>
          Live runtime &amp; usage
        </Typography>
        <Chip
          label="live_text"
          sx={{
            ...semanticChipSx("prov-live"),
            fontFamily: monoTextSx.fontFamily,
            fontSize: "0.625rem",
          }}
        />
        <Box
          component="span"
          sx={{ ...monoTextSx, fontSize: "0.6875rem", color: "text.secondary" }}
        >
          {label} · {attempt.attempt_id}
        </Box>
      </Box>
      <Box
        component="dl"
        sx={{
          mt: 1,
          m: 0,
          display: "grid",
          gap: 1,
          columnGap: 2,
          gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr", lg: "1fr 1fr 1fr" },
        }}
      >
        {rows.map((row) => (
          <Box key={row.label} sx={{ minWidth: 0 }}>
            <Typography component="dt" variant="caption" color="text.secondary">
              {row.label}
            </Typography>
            <Box
              component="dd"
              className="tabular-nums"
              sx={{
                m: 0,
                fontFamily: monoTextSx.fontFamily,
                fontSize: "0.75rem",
                wordBreak: "break-all",
                color: "text.primary",
              }}
            >
              {row.value}
            </Box>
          </Box>
        ))}
      </Box>
    </Box>
  );
}

function RawJsonBlock({ attempt, label }: { attempt: LoadedAttempt | null; label: string }) {
  if (!attempt) {
    return (
      <Box
        sx={{
          ...semanticSurfaceSx("review"),
          borderRadius: "6px",
          border: "1px dashed",
          px: 1.5,
          py: 1.5,
          fontSize: "0.75rem",
        }}
      >
        {label} attempt is missing; raw JSON is unavailable.
      </Box>
    );
  }
  return (
    <Box component="section" aria-label={`Raw JSON for ${label}`} sx={{ display: "grid", gap: 1 }}>
      <Typography variant="caption" color="text.secondary">
        Raw saved artifacts for{" "}
        <Box component="span" sx={{ fontFamily: monoTextSx.fontFamily }}>
          {label}
        </Box>{" "}
        (
        <Box component="span" sx={{ fontFamily: monoTextSx.fontFamily }}>
          {attempt.attempt_id}
        </Box>
        ), verbatim from disk; never recomputed in TypeScript.
      </Typography>
      <Box
        sx={{
          maxHeight: 440,
          overflow: "auto",
          borderRadius: "12px",
          border: "1px solid var(--cb-palette-divider)",
          backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
        }}
      >
        <Box
          component="pre"
          sx={{
            m: 0,
            p: 1.5,
            fontFamily: monoTextSx.fontFamily,
            fontSize: "0.6875rem",
            lineHeight: 1.6,
            whiteSpace: "pre",
            color: "text.primary",
          }}
        >
          {buildRawAttemptJson(attempt)}
        </Box>
      </Box>
    </Box>
  );
}

function SideBySideDiff({
  pair,
  highlightKey,
  timelineRef,
}: {
  pair: PairedTrial;
  highlightKey: string | null;
  timelineRef: RefObject<HTMLDivElement | null>;
}) {
  const lanes: Array<{ lane: LaneKind; title: string; subtitle: string }> = [
    {
      lane: "conversation",
      title: "Conversation / Delivered Phrase",
      subtitle: "Exact delivered text with Unicode code-point span highlights · not voice evidence",
    },
    {
      lane: "transport",
      title: "Transport Events",
      subtitle: "request_sent, response_delivered, response_timeout grouped by request_key and attempt",
    },
    {
      lane: "ledger",
      title: "Authoritative Booking Ledger",
      subtitle: "Authorized caller commits vs excluded competitor writes and terminal snapshot",
    },
  ];
  return (
    <Box ref={timelineRef} sx={{ display: "grid", gap: 2 }}>
      {lanes.map((item) => (
        <Box
          key={item.lane}
          component="section"
          aria-label={`Side-by-side ${item.title}`}
          sx={{
            borderRadius: "14px",
            border: "1px solid var(--cb-palette-divider)",
            backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
            p: 1.5,
            minWidth: 0,
          }}
        >
          <Typography component="h3" variant="subtitle1" sx={{ fontWeight: 600 }}>
            {item.title}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: "block" }}>
            {item.subtitle}
          </Typography>
          <Box sx={{ mt: 1.5 }}>
            <SideBySideLaneGrid lane={item.lane} pair={pair} highlightKey={highlightKey} />
          </Box>
        </Box>
      ))}
    </Box>
  );
}

function tabPanelProps(value: string, active: string) {
  return {
    role: "tabpanel" as const,
    hidden: active !== value,
  };
}

export function CaseInspector({
  pair,
  notes,
  onNotesChange,
  storageWarning,
  variant,
  isDesktop,
  onClose,
  personaPreference,
}: CaseInspectorProps) {
  const initialMode: SideMode = pair.candidate ? "candidate" : pair.baseline ? "baseline" : "candidate";
  const [sideMode, setSideMode] = useState<SideMode>(initialMode);
  const [desktopTab, setDesktopTab] = useState<string>("timeline");
  const [narrowTab, setNarrowTab] = useState<string>("conversation");
  const [diffTab, setDiffTab] = useState<string>("findings");
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  const [jumpNotice, setJumpNotice] = useState<string | null>(null);
  const [scrollTarget, setScrollTarget] = useState<{ attemptId: string; eventId: string } | null>(
    null,
  );
  const shouldReduceMotion = useReducedMotion();
  const inspectorRef = useRef<HTMLDivElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (variant !== "page") return;
    // Full-page narrow inspector starts at the top of the document.
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    const handler = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [variant, onClose]);

  useEffect(() => {
    if (!scrollTarget) return;
    const timer = window.setTimeout(() => {
      const domId = eventRowDomId(scrollTarget.attemptId, scrollTarget.eventId);
      const root = inspectorRef.current;
      let target: HTMLElement | null = null;
      if (root) {
        const rows = Array.from(root.querySelectorAll<HTMLElement>("[data-event-id]"));
        target = rows.find((row) => row.id === domId) ?? null;
      }
      if (!target) {
        target = document.getElementById(domId);
      }
      target?.scrollIntoView({
        block: "nearest",
        behavior: shouldReduceMotion ? "auto" : "smooth",
      });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [scrollTarget, sideMode, variant, isDesktop, shouldReduceMotion, desktopTab, narrowTab]);

  const activeAttempt =
    sideMode === "baseline" ? pair.baseline : sideMode === "candidate" ? pair.candidate : null;
  const notesAttempt = sideMode === "baseline" ? pair.baseline : (pair.candidate ?? pair.baseline);
  const activeLabel = sideMode === "baseline" ? "baseline" : "candidate";

  const changeMode = (mode: SideMode) => {
    setSideMode(mode);
    setDesktopTab("timeline");
    setNarrowTab("conversation");
    setDiffTab("findings");
    setHighlightKey(null);
    setJumpNotice(null);
  };

  const handleCitationClick = (eventId: string, sourceAttempt: LoadedAttempt | null) => {
    // Search only the attempt that owns the citation; never fall back to the
    // opposite build's trace, where the same event_id may name a different event.
    const targetEvent =
      sourceAttempt?.events.find((event) => event.event_id === eventId) ?? null;
    if (!sourceAttempt || !targetEvent) {
      setHighlightKey(null);
      setJumpNotice(`${eventId} (event unavailable)`);
      return;
    }
    const target = sourceAttempt;
    if (sideMode !== "diff" && activeAttempt && target.attempt_id !== activeAttempt.attempt_id) {
      setSideMode(target.attempt_id === pair.baseline?.attempt_id ? "baseline" : "candidate");
    }
    if (sideMode !== "diff") {
      if (isDesktop) {
        setDesktopTab("timeline");
      } else if (targetEvent.source === "conversation") {
        setNarrowTab("conversation");
      } else if (targetEvent.source === "transport") {
        setNarrowTab("transport");
      } else {
        setNarrowTab("ledger");
      }
    }
    setHighlightKey(`${target.attempt_id}:${eventId}`);
    setJumpNotice(`Jumped to ${eventId} in ${target.build_id} (${target.attempt_id}).`);
    setScrollTarget({ attemptId: target.attempt_id, eventId });
  };

  const unavailableJump = jumpNotice?.includes("(event unavailable)") ?? false;
  const persona: PersonaPreference = personaPreference ?? { ...DEFAULT_PERSONA_PREFERENCE };
  const personaSide: "baseline" | "candidate" =
    sideMode === "baseline" ? "baseline" : pair.candidate ? "candidate" : "baseline";
  const personaAttempt = personaSide === "baseline" ? pair.baseline : pair.candidate;
  const personaClaimAudit =
    personaSide === "baseline" ? pair.baselineClaimAudit : pair.candidateClaimAudit;
  const hasContradiction =
    (personaAttempt?.audit?.results.some((result) => result.verdict === "Contradiction") ??
      false) ||
    (personaClaimAudit?.contradiction ?? 0) > 0;
  const personaIncomplete =
    sideMode === "diff"
      ? pair.incomplete
      : hasIncompleteEvidence(personaAttempt) ||
        (personaAttempt?.issues.some((issue) => issue.level === "incomplete") ?? true);
  const citationState: CitationState = unavailableJump
    ? "unavailable"
    : highlightKey !== null
      ? "jumped"
      : "none";
  const personaExpression = deriveInspectorPersonaExpression({
    verdict: personaAttempt?.evaluation?.verdict ?? null,
    ruleIds: attemptRuleIds(personaAttempt),
    hasContradiction,
    incomplete: personaIncomplete,
    citationState,
  });

  const desktopTabs = activeAttempt ? (
    <Box key={`desktop-${sideMode}-${activeAttempt.attempt_id}`} sx={{ minWidth: 0 }}>
      <Tabs
        value={desktopTab}
        onChange={(_event, value) => setDesktopTab(String(value))}
        aria-label="Case inspector sections"
        selectionFollowsFocus
        sx={{ mb: 1.5 }}
      >
        <Tab value="timeline" label="Timeline" />
        <Tab value="findings" label="Findings & Claims" />
        <Tab value="raw" label="Raw JSON" />
      </Tabs>
      <Box
        {...tabPanelProps("timeline", desktopTab)}
        sx={{ display: desktopTab === "timeline" ? "block" : "none" }}
      >
        <Box
          ref={timelineRef}
          data-testid="timeline-lanes"
          sx={{
            display: "grid",
            gap: 1.5,
            gridTemplateColumns: { xs: "1fr", lg: "1fr 1fr 1fr" },
            minWidth: 0,
          }}
        >
          <LanePanel
            title="Conversation / Delivered Phrase"
            subtitle="Code-point spans · not voice evidence"
            accentTone="prov-scripted"
          >
            <ConversationLane attempt={activeAttempt} highlightKey={highlightKey} />
          </LanePanel>
          <LanePanel
            title="Transport Events"
            subtitle="request_key grouping · attempt order"
            accentTone="neutral"
          >
            <TransportLane attempt={activeAttempt} highlightKey={highlightKey} />
          </LanePanel>
          <LanePanel
            title="Authoritative Booking Ledger"
            subtitle="Authorized vs excluded competitor writes"
            accentTone="pass"
          >
            <LedgerLane attempt={activeAttempt} highlightKey={highlightKey} />
          </LanePanel>
        </Box>
      </Box>
      <Box
        {...tabPanelProps("findings", desktopTab)}
        sx={{ display: desktopTab === "findings" ? "block" : "none" }}
      >
        <FindingsClaimsPanel
          attempt={activeAttempt}
          notes={notes}
          onNotesChange={onNotesChange}
          onCitationClick={handleCitationClick}
          sideBySide
        />
      </Box>
      <Box
        {...tabPanelProps("raw", desktopTab)}
        sx={{ display: desktopTab === "raw" ? "block" : "none" }}
      >
        <RawJsonBlock attempt={activeAttempt} label={activeLabel} />
      </Box>
    </Box>
  ) : (
    <MissingAttemptNotice label={activeLabel} />
  );

  const narrowTabs = activeAttempt ? (
    <Box key={`narrow-${sideMode}-${activeAttempt.attempt_id}`} sx={{ minWidth: 0 }}>
      <Tabs
        value={narrowTab}
        onChange={(_event, value) => setNarrowTab(String(value))}
        aria-label="Case inspector sections"
        variant="standard"
        selectionFollowsFocus
        sx={NARROW_TABS_SX}
      >
        <Tab value="conversation" label="Conversation" />
        <Tab value="transport" label="Transport" />
        <Tab value="ledger" label="Ledger" />
        <Tab value="findings" label="Findings & Claims" />
        <Tab value="raw" label="Raw JSON" />
      </Tabs>
      <Box
        {...tabPanelProps("conversation", narrowTab)}
        sx={{ display: narrowTab === "conversation" ? "block" : "none" }}
      >
        <Box ref={narrowTab === "conversation" ? timelineRef : undefined} data-testid="timeline-lane">
          <LaneContentByLane lane="conversation" attempt={activeAttempt} highlightKey={highlightKey} />
        </Box>
      </Box>
      <Box
        {...tabPanelProps("transport", narrowTab)}
        sx={{ display: narrowTab === "transport" ? "block" : "none" }}
      >
        <Box ref={narrowTab === "transport" ? timelineRef : undefined} data-testid="timeline-lane">
          <LaneContentByLane lane="transport" attempt={activeAttempt} highlightKey={highlightKey} />
        </Box>
      </Box>
      <Box
        {...tabPanelProps("ledger", narrowTab)}
        sx={{ display: narrowTab === "ledger" ? "block" : "none" }}
      >
        <Box ref={narrowTab === "ledger" ? timelineRef : undefined} data-testid="timeline-lane">
          <LaneContentByLane lane="ledger" attempt={activeAttempt} highlightKey={highlightKey} />
        </Box>
      </Box>
      <Box
        {...tabPanelProps("findings", narrowTab)}
        sx={{ display: narrowTab === "findings" ? "block" : "none" }}
      >
        <FindingsClaimsPanel
          attempt={activeAttempt}
          notes={notes}
          onNotesChange={onNotesChange}
          onCitationClick={handleCitationClick}
        />
      </Box>
      <Box
        {...tabPanelProps("raw", narrowTab)}
        sx={{ display: narrowTab === "raw" ? "block" : "none" }}
      >
        <RawJsonBlock attempt={activeAttempt} label={activeLabel} />
      </Box>
    </Box>
  ) : (
    <MissingAttemptNotice label={activeLabel} />
  );

  return (
    <Box
      ref={inspectorRef}
      data-testid="case-inspector"
      data-variant={variant}
      sx={{
        display: "flex",
        flexDirection: "column",
        gap: 2,
        minWidth: 0,
        p: { xs: 2, sm: 2.5 },
      }}
    >
      <Box
        component="header"
        sx={{
          display: "flex",
          flexDirection: "column",
          gap: 1.5,
          borderBottom: "1px solid var(--cb-palette-divider)",
          pb: 2,
        }}
      >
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
            <Typography component="h2" variant="h2" sx={{ fontWeight: 600 }}>
              Case Inspector
            </Typography>
            <Box
              sx={{
                mt: 0.5,
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                columnGap: 1,
                rowGap: 0.5,
                fontSize: "0.75rem",
                color: "text.secondary",
              }}
            >
              <Box component="span" sx={{ ...monoTextSx, color: "text.primary" }}>
                {pair.case_id}
              </Box>
              <span aria-hidden="true">·</span>
              <Box component="span" sx={monoTextSx}>seed {pair.seed}</Box>
              <span aria-hidden="true">·</span>
              <Box component="span" sx={monoTextSx}>rep {pair.repetition}</Box>
              <span aria-hidden="true">·</span>
              <Box component="span" sx={{ ...monoTextSx, overflowWrap: "anywhere" }}>
                {pair.key}
              </Box>
            </Box>
          </Box>
          <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
            {variant === "page" ? (
              <Button
                type="button"
                variant="outlined"
                size="small"
                startIcon={<ArrowBackRoundedIcon aria-hidden="true" />}
                onClick={onClose}
              >
                Back to comparison
              </Button>
            ) : null}
            <Button
              type="button"
              variant="text"
              size="small"
              startIcon={<CloseRoundedIcon aria-hidden="true" />}
              aria-label="Close case inspector"
              onClick={onClose}
            >
              Close
            </Button>
          </Box>
        </Box>

        <Box
          sx={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 1,
            minWidth: 0,
          }}
        >
          <Typography variant="caption" color="text.secondary">
            Verdicts
          </Typography>
          <Chip
            label={`Baseline ${pair.baselineVerdict ?? "Missing"}`}
            sx={semanticChipSx(verdictTone(pair.baselineVerdict))}
          />
          <ArrowForwardRoundedIcon
            aria-hidden="true"
            sx={{ fontSize: 14, color: "text.secondary" }}
          />
          <Chip
            label={`Candidate ${pair.candidateVerdict ?? "Missing"}`}
            sx={semanticChipSx(verdictTone(pair.candidateVerdict))}
          />
          <Chip
            data-testid="inspector-delta"
            label={`Delta: ${pair.delta}`}
            sx={semanticChipSx(deltaTone(pair.delta))}
          />
          {pair.incomplete ? (
            <Chip label="Incomplete artifacts" sx={semanticChipSx("review", true)} />
          ) : null}
          {persona.enabled ? (
            <Box
              sx={{
                display: "inline-flex",
                ml: { xs: 0, sm: "auto" },
                flexShrink: 0,
              }}
            >
              <AgentPersona
                testId="inspector-persona"
                figure={persona.figure}
                tint={persona.tint}
                feeling={personaExpression.feeling}
                activity={personaExpression.activity}
                accent={personaExpression.accent}
                framing="face"
                followPointer
                target={citationState === "jumped" ? timelineRef : null}
                sx={(theme) => ({
                  width: { xs: 84, md: 112 },
                  height: { xs: 84, md: 112 },
                  borderRadius: "16px",
                  border: "1px solid #DDD6C9",
                  boxShadow: "none",
                  ...theme.applyStyles("dark", {
                    borderColor: "#1F1F23",
                    boxShadow: "none",
                  }),
                })}
              />
            </Box>
          ) : null}
        </Box>

        <Box
          role="group"
          aria-label="Baseline vs candidate view"
          sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}
        >
          <Typography variant="caption" color="text.secondary">
            Attempt view
          </Typography>
          <Button
            type="button"
            size="small"
            variant={sideMode === "candidate" ? "contained" : "outlined"}
            aria-pressed={sideMode === "candidate"}
            disabled={!pair.candidate}
            onClick={() => changeMode("candidate")}
          >
            Candidate
          </Button>
          <Button
            type="button"
            size="small"
            variant={sideMode === "baseline" ? "contained" : "outlined"}
            aria-pressed={sideMode === "baseline"}
            disabled={!pair.baseline}
            onClick={() => changeMode("baseline")}
          >
            Baseline
          </Button>
          <Button
            type="button"
            size="small"
            variant={sideMode === "diff" ? "contained" : "outlined"}
            aria-pressed={sideMode === "diff"}
            onClick={() => changeMode("diff")}
          >
            Side-by-side
          </Button>
        </Box>
      </Box>

      {pair.incomplete ? (
        <Box
          role="status"
          sx={{
            ...semanticSurfaceSx("review"),
            borderRadius: "8px",
            border: "1px solid",
            px: 1.5,
            py: 1.25,
            fontSize: "0.75rem",
          }}
        >
          <Typography variant="body2" component="p" sx={{ fontWeight: 600 }}>
            Incomplete evidence or artifacts
          </Typography>
          <Box component="ul" sx={{ mt: 0.5, mb: 0, pl: 2, display: "grid", gap: 0.25 }}>
            {pair.incompleteReasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </Box>
        </Box>
      ) : null}

      <Box sx={{ display: "grid", gap: 1.5 }}>
        {sideMode === "diff" ? (
          <Box
            sx={{
              display: "grid",
              gap: 1.5,
              gridTemplateColumns: { xs: "1fr", lg: "1fr 1fr" },
            }}
          >
            <CompletenessBar attempt={pair.baseline} label="Baseline" />
            <CompletenessBar attempt={pair.candidate} label="Candidate" />
          </Box>
        ) : (
          <CompletenessBar
            attempt={activeAttempt}
            label={sideMode === "baseline" ? "Baseline" : "Candidate"}
          />
        )}
        {sideMode === "diff" ? (
          <Box
            sx={{
              display: "grid",
              gap: 1.5,
              gridTemplateColumns: { xs: "1fr", lg: "1fr 1fr" },
            }}
          >
            {pair.baseline ? <RuntimeUsagePanel attempt={pair.baseline} label="Baseline" /> : null}
            {pair.candidate ? <RuntimeUsagePanel attempt={pair.candidate} label="Candidate" /> : null}
          </Box>
        ) : activeAttempt ? (
          <RuntimeUsagePanel
            attempt={activeAttempt}
            label={sideMode === "baseline" ? "Baseline" : "Candidate"}
          />
        ) : null}
      </Box>

      {jumpNotice ? (
        <Box
          role="status"
          aria-live="polite"
          data-testid="citation-jump-status"
          sx={{
            ...semanticSurfaceSx(unavailableJump ? "review" : "pass"),
            borderRadius: "6px",
            border: "1px solid",
            px: 1.5,
            py: 1,
            fontSize: "0.75rem",
          }}
        >
          {jumpNotice}
        </Box>
      ) : null}

      {sideMode === "diff" ? (
        <Box sx={{ display: "grid", gap: 2 }}>
          <SideBySideDiff pair={pair} highlightKey={highlightKey} timelineRef={timelineRef} />
          <Box key={`diff-${pair.key}`} sx={{ minWidth: 0 }}>
            <Tabs
              value={diffTab}
              onChange={(_event, value) => setDiffTab(String(value))}
              aria-label="Side-by-side detail sections"
              selectionFollowsFocus
              sx={{ mb: 1.5 }}
            >
              <Tab value="findings" label="Findings & Claims" />
              <Tab value="raw" label="Raw JSON" />
            </Tabs>
            <Box
              role="tabpanel"
              sx={{ display: diffTab === "findings" ? "block" : "none" }}
            >
              <Box
                sx={{
                  display: "grid",
                  gap: 2,
                  gridTemplateColumns: { xs: "1fr", xl: "1fr 1fr" },
                }}
              >
                <Box sx={{ display: "grid", gap: 1, minWidth: 0 }}>
                  <Typography variant="overline" color="text.secondary">
                    Baseline
                  </Typography>
                  <FindingsClaimsPanel
                    attempt={pair.baseline}
                    notes={notes}
                    onNotesChange={onNotesChange}
                    onCitationClick={handleCitationClick}
                  />
                </Box>
                <Box sx={{ display: "grid", gap: 1, minWidth: 0 }}>
                  <Typography variant="overline" color="text.secondary">
                    Candidate
                  </Typography>
                  <FindingsClaimsPanel
                    attempt={pair.candidate}
                    notes={notes}
                    onNotesChange={onNotesChange}
                    onCitationClick={handleCitationClick}
                  />
                </Box>
              </Box>
            </Box>
            <Box role="tabpanel" sx={{ display: diffTab === "raw" ? "block" : "none" }}>
              <Box sx={{ display: "grid", gap: 2 }}>
                <RawJsonBlock attempt={pair.baseline} label="baseline" />
                <RawJsonBlock attempt={pair.candidate} label="candidate" />
              </Box>
            </Box>
          </Box>
        </Box>
      ) : isDesktop ? (
        desktopTabs
      ) : (
        narrowTabs
      )}

      {notesAttempt ? (
        <Box sx={{ display: "grid", gap: 0.5 }}>
          {sideMode === "diff" && pair.baseline && pair.candidate ? (
            <Typography variant="caption" color="text.secondary">
              Showing notes for the candidate attempt; switch to Baseline to edit baseline notes.
            </Typography>
          ) : null}
          <ReviewerNotes
            attemptId={notesAttempt.attempt_id}
            verdict={notesAttempt.evaluation?.verdict ?? null}
            isReview={
              notesAttempt.evaluation?.verdict === "Review" ||
              (notesAttempt.attempt_id === pair.candidate?.attempt_id && pair.delta === "Review")
            }
            notes={notes}
            onNotesChange={onNotesChange}
            storageWarning={storageWarning}
          />
        </Box>
      ) : (
        <Box
          sx={{
            ...semanticSurfaceSx("review"),
            borderRadius: "6px",
            border: "1px dashed",
            px: 1.5,
            py: 1,
            fontSize: "0.75rem",
          }}
        >
          No attempt is available for reviewer notes on this trial key.
        </Box>
      )}
    </Box>
  );
}

export { CitationButton };
