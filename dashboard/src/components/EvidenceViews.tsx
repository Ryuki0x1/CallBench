import type { ReactNode } from "react";
import { Box, Button, Chip, Typography } from "@mui/material";
import CheckCircleRoundedIcon from "@mui/icons-material/CheckCircleRounded";
import WarningAmberRoundedIcon from "@mui/icons-material/WarningAmberRounded";
import { EntityNoteField } from "@/components/ReviewerNotes";
import {
  attemptEventIds,
  collectClaimSpans,
  eventRowDomId,
  laneEvents,
  malformedClaimRows,
  payloadBoolean,
  payloadNumber,
  payloadString,
  type ClaimHighlightSpan,
} from "@/lib/evidence";
import {
  claimNoteKey,
  findingNoteKey,
  type NotesDocument,
} from "@/lib/notes";
import {
  claimVerdictTone,
  conversationProvenanceTone,
  formatNullableNumber,
  formatOffsetMs,
  monoTextSx,
  severityTone,
  verdictTone,
  type SemanticTone,
} from "@/lib/presentation";
import type { LoadedAttempt } from "@/lib/reader";
import type { ClaimAuditResult, Finding, TraceEvent } from "@/lib/schemas";
import { sliceCodePoints } from "@/lib/textSpan";
import {
  semanticChipSx,
  semanticSurfaceSx,
} from "@/lib/presentation";

export interface CitationButtonProps {
  eventId: string;
  attempt: LoadedAttempt | null;
  onCitationClick: (eventId: string, attempt: LoadedAttempt | null) => void;
}

export function CitationButton({ eventId, attempt, onCitationClick }: CitationButtonProps) {
  const available = attempt ? attemptEventIds(attempt).has(eventId) : false;
  return (
    <Button
      type="button"
      variant="outlined"
      size="small"
      onClick={() => onCitationClick(eventId, attempt)}
      sx={{
        ...monoTextSx,
        fontSize: "0.6875rem",
        minHeight: 24,
        px: 1,
        py: 0.25,
        lineHeight: 1.3,
        wordBreak: "break-all",
        textTransform: "none",
        textAlign: "left",
        ...(available
          ? {
              borderColor: "rgb(var(--cb-palette-focusRing-mainChannel) / 0.4)",
              color: "var(--cb-palette-text-primary)",
            }
          : {
              borderStyle: "dashed",
              borderColor: "rgb(var(--cb-palette-review-mainChannel) / 0.6)",
              backgroundColor: "var(--cb-palette-review-bg)",
              color: "var(--cb-palette-review-main)",
            }),
      }}
      aria-label={
        available ? `Jump to cited event ${eventId}` : `Cited event ${eventId} (event unavailable)`
      }
    >
      {eventId}
      {available ? null : " (event unavailable)"}
    </Button>
  );
}

interface HighlightSegment {
  text: string;
  span: ClaimHighlightSpan | null;
}

interface SpanProblem {
  span: ClaimHighlightSpan;
  reason: string;
}

function buildHighlightedSegments(
  text: string,
  spans: ClaimHighlightSpan[],
): { segments: HighlightSegment[]; problems: SpanProblem[] } {
  const chars = Array.from(text);
  const ordered = spans
    .slice()
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const segments: HighlightSegment[] = [];
  const problems: SpanProblem[] = [];
  let cursor = 0;
  for (const span of ordered) {
    const result = sliceCodePoints(text, span.start, span.end);
    if (!result.valid) {
      problems.push({ span, reason: result.reason ?? "Invalid code-point offsets." });
      continue;
    }
    if (span.start < cursor) {
      problems.push({ span, reason: "Span overlaps an earlier claim span." });
      continue;
    }
    if (span.quote !== null && span.quote !== result.quote) {
      problems.push({
        span,
        reason: `Quote mismatch: claim says ${JSON.stringify(span.quote)} but [${span.start}, ${span.end}) slices ${JSON.stringify(result.quote)}.`,
      });
    }
    if (span.start > cursor) {
      segments.push({ text: chars.slice(cursor, span.start).join(""), span: null });
    }
    segments.push({ text: result.quote, span });
    cursor = span.end;
  }
  if (cursor < chars.length) {
    segments.push({ text: chars.slice(cursor).join(""), span: null });
  }
  if (segments.length === 0) {
    segments.push({ text, span: null });
  }
  return { segments, problems };
}

interface EventRowProps {
  attempt: LoadedAttempt;
  event: TraceEvent;
  highlighted: boolean;
  children: ReactNode;
}

function EventRow({ attempt, event, highlighted, children }: EventRowProps) {
  return (
    <Box
      component="li"
      id={eventRowDomId(attempt.attempt_id, event.event_id)}
      data-event-id={event.event_id}
      data-highlighted={highlighted ? "true" : undefined}
      sx={{
        borderRadius: "10px",
        border: "1px solid",
        px: 1.5,
        py: 1,
        transition: "border-color 120ms ease, background-color 120ms ease",
        ...(highlighted
          ? {
              borderColor: "var(--cb-palette-focusRing-main)",
              backgroundColor: "var(--cb-palette-prov-scripted-bg)",
              boxShadow:
                "0 0 0 2px rgb(var(--cb-palette-focusRing-mainChannel) / 0.3)",
            }
          : {
              borderColor: "var(--cb-palette-divider)",
              backgroundColor: "var(--cb-palette-background-paper)",
            }),
      }}
    >
      <Box
        sx={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 1,
          fontSize: "0.6875rem",
          color: "text.secondary",
        }}
      >
        <Box component="span" sx={{ ...monoTextSx, color: "text.primary" }}>
          {event.event_id}
        </Box>
        <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 1 }}>
          <span className="tabular-nums">seq {event.seq}</span>
          <span className="tabular-nums">{formatOffsetMs(event.offset_ms)}</span>
        </Box>
      </Box>
      <Box sx={{ mt: 0.75 }}>{children}</Box>
    </Box>
  );
}

function LaneEmpty({ message }: { message: string }) {
  return (
    <Box
      sx={{
        borderRadius: "10px",
        border: "1px dashed var(--cb-palette-divider)",
        px: 1.5,
        py: 2,
        textAlign: "center",
        fontSize: "0.75rem",
        color: "text.secondary",
      }}
    >
      {message}
    </Box>
  );
}

function EventChip({
  label,
  tone,
  dashed = false,
  mono = false,
}: {
  label: ReactNode;
  tone?: SemanticTone;
  dashed?: boolean;
  mono?: boolean;
}) {
  return (
    <Chip
      label={label}
      sx={{
        ...(tone ? semanticChipSx(tone, dashed) : {}),
        ...(dashed && !tone ? { borderStyle: "dashed" } : {}),
        ...(mono ? { fontFamily: monoTextSx.fontFamily, fontSize: "0.625rem" } : {}),
      }}
    />
  );
}

export interface LaneProps {
  attempt: LoadedAttempt;
  highlightKey: string | null;
}

export function ConversationLane({ attempt, highlightKey }: LaneProps) {
  const events = laneEvents(attempt, "conversation");
  const spans = collectClaimSpans(attempt);
  return (
    <Box sx={{ display: "grid", gap: 1 }}>
      {events.length === 0 ? (
        <LaneEmpty message="No conversation events recorded in this trace." />
      ) : (
        <Box component="ol" sx={{ display: "grid", gap: 1, m: 0, p: 0, listStyle: "none" }}>
          {events.map((event) => {
            const speaker = payloadString(event.payload, "speaker") ?? "unknown";
            const text = payloadString(event.payload, "text") ?? "(no delivered text)";
            const evidenceKind =
              payloadString(event.payload, "evidence_kind") ??
              (event.type === "conversation.assistant_delivered"
                ? attempt.manifest?.assistant_mode === "live_text"
                  ? "live_delivered_text"
                  : "scripted_delivered_text"
                : null);
            const isVoice = payloadBoolean(event.payload, "is_voice_evidence");
            const eventSpans = spans.filter((span) => span.event_id === event.event_id);
            const { segments, problems } = buildHighlightedSegments(text, eventSpans);
            const highlighted = highlightKey === `${attempt.attempt_id}:${event.event_id}`;
            return (
              <EventRow
                key={event.event_id}
                attempt={attempt}
                event={event}
                highlighted={highlighted}
              >
                <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
                  <EventChip
                    label={
                      event.type === "conversation.caller_acceptance"
                        ? "Caller acceptance"
                        : event.type === "conversation.assistant_delivered"
                          ? "Assistant delivered"
                          : event.type
                    }
                  />
                  <EventChip
                    label={
                      <>
                        speaker:{" "}
                        <Box component="span" sx={{ fontFamily: monoTextSx.fontFamily }}>
                          {speaker}
                        </Box>
                      </>
                    }
                  />
                  {evidenceKind ? (
                    <EventChip
                      label={
                        evidenceKind === "live_delivered_text"
                          ? "live"
                          : evidenceKind === "scripted_delivered_text"
                            ? "scripted"
                            : evidenceKind
                      }
                      tone={conversationProvenanceTone(evidenceKind)}
                      mono
                    />
                  ) : null}
                  {isVoice === false ? (
                    <EventChip label="Not voice evidence" tone="neutral" dashed />
                  ) : null}
                  {isVoice === true ? <EventChip label="voice evidence" /> : null}
                </Box>
                <Typography
                  component="p"
                  sx={{
                    mt: 1,
                    whiteSpace: "pre-wrap",
                    fontSize: "0.8125rem",
                    lineHeight: 1.6,
                    color: "text.primary",
                  }}
                >
                  {segments.map((segment, index) =>
                    segment.span ? (
                      <Box
                        key={`${segment.span.claim_id}-${index}`}
                        component="mark"
                        tabIndex={0}
                        data-span-start={segment.span.start}
                        data-span-end={segment.span.end}
                        data-claim-id={segment.span.claim_id}
                        title={`[${segment.span.start}, ${segment.span.end}) code points · ${segment.span.claim_id}${segment.span.verdict ? ` · ${segment.span.verdict}` : ""}`}
                        sx={{
                          borderRadius: "3px",
                          backgroundColor: "var(--cb-palette-review-bg)",
                          px: "2px",
                          fontWeight: 500,
                          color: "var(--cb-palette-review-main)",
                          textDecoration: "underline dotted",
                          textUnderlineOffset: "2px",
                          "&:focus-visible": {
                            outline: "2px solid var(--cb-palette-focusRing-main)",
                            outlineOffset: 2,
                          },
                        }}
                      >
                        {segment.text}
                      </Box>
                    ) : (
                      <span key={`text-${index}`}>{segment.text}</span>
                    ),
                  )}
                </Typography>
                {problems.length > 0 ? (
                  <Box sx={{ mt: 1, display: "grid", gap: 0.5 }}>
                    {problems.map((problem, index) => (
                      <Box
                        key={`${problem.span.claim_id}-problem-${index}`}
                        sx={{
                          ...semanticSurfaceSx("review"),
                          borderRadius: "10px",
                          border: "1px solid",
                          px: 1,
                          py: 0.5,
                          fontSize: "0.6875rem",
                        }}
                      >
                        <Box component="span" sx={{ fontFamily: monoTextSx.fontFamily }}>
                          [{problem.span.start}, {problem.span.end})
                        </Box>{" "}
                        {problem.span.claim_id}: {problem.reason}
                      </Box>
                    ))}
                  </Box>
                ) : null}
                {eventSpans.length > 0 ? (
                  <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 1 }}>
                    Claim spans use Unicode code-point offsets{" "}
                    <Box component="span" sx={{ fontFamily: monoTextSx.fontFamily }}>
                      [start, end)
                    </Box>{" "}
                    matching Python{" "}
                    <Box component="span" sx={{ fontFamily: monoTextSx.fontFamily }}>
                      str
                    </Box>{" "}
                    slicing.
                  </Typography>
                ) : null}
              </EventRow>
            );
          })}
        </Box>
      )}
    </Box>
  );
}

export function TransportLane({ attempt, highlightKey }: LaneProps) {
  const events = laneEvents(attempt, "transport");
  return (
    <Box sx={{ display: "grid", gap: 1 }}>
      {events.length === 0 ? (
        <LaneEmpty message="No transport events recorded in this trace." />
      ) : (
        <Box component="ol" sx={{ display: "grid", gap: 1, m: 0, p: 0, listStyle: "none" }}>
          {events.map((event) => {
            const requestKey = payloadString(event.payload, "request_key") ?? "unknown";
            const attemptNo = payloadNumber(event.payload, "attempt");
            const slotId = payloadString(event.payload, "slot_id");
            const outcome = payloadString(event.payload, "outcome");
            const detail = payloadString(event.payload, "detail");
            const highlighted = highlightKey === `${attempt.attempt_id}:${event.event_id}`;
            const tone: SemanticTone =
              event.type === "transport.response_timeout"
                ? "fail"
                : event.type === "transport.response_delivered"
                  ? "pass"
                  : "neutral";
            return (
              <EventRow
                key={event.event_id}
                attempt={attempt}
                event={event}
                highlighted={highlighted}
              >
                <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
                  <EventChip label={event.type.replace("transport.", "")} tone={tone} />
                  <EventChip label={`request_key: ${requestKey}`} mono />
                  {attemptNo !== null ? (
                    <EventChip label={`attempt #${attemptNo}`} />
                  ) : null}
                  {slotId ? <EventChip label={`slot: ${slotId}`} mono /> : null}
                </Box>
                <Box
                  component="dl"
                  sx={{
                    mt: 1,
                    display: "grid",
                    gridTemplateColumns: "auto 1fr",
                    columnGap: 1,
                    rowGap: 0.25,
                    m: 0,
                    fontSize: "0.75rem",
                  }}
                >
                  {outcome ? (
                    <>
                      <Typography component="dt" variant="caption" color="text.secondary">
                        outcome
                      </Typography>
                      <Box component="dd" sx={{ m: 0, fontFamily: monoTextSx.fontFamily }}>
                        {outcome}
                      </Box>
                    </>
                  ) : null}
                  {detail ? (
                    <>
                      <Typography component="dt" variant="caption" color="text.secondary">
                        detail
                      </Typography>
                      <Box component="dd" sx={{ m: 0, fontFamily: monoTextSx.fontFamily }}>
                        {detail}
                      </Box>
                    </>
                  ) : null}
                  {payloadString(event.payload, "intent_id") ? (
                    <>
                      <Typography component="dt" variant="caption" color="text.secondary">
                        intent
                      </Typography>
                      <Box
                        component="dd"
                        sx={{
                          m: 0,
                          fontFamily: monoTextSx.fontFamily,
                          wordBreak: "break-all",
                        }}
                      >
                        {payloadString(event.payload, "intent_id")}
                      </Box>
                    </>
                  ) : null}
                </Box>
              </EventRow>
            );
          })}
        </Box>
      )}
    </Box>
  );
}

export function LedgerLane({ attempt, highlightKey }: LaneProps) {
  const events = laneEvents(attempt, "calendar");
  const calendarComplete = attempt.manifest?.evidence_completeness?.calendar;
  const hasTerminal = events.some((event) => event.type === "calendar.terminal_snapshot");
  const authorizedCount = events.filter(
    (event) =>
      event.type === "calendar.revision_committed" &&
      event.payload.actor === "calendar_simulator",
  ).length;
  const competitorCount = events.filter(
    (event) =>
      event.type === "calendar.revision_committed" && event.payload.actor === "competitor",
  ).length;

  return (
    <Box sx={{ display: "grid", gap: 1 }}>
      <Box
        sx={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 1,
          fontSize: "0.6875rem",
          color: "text.secondary",
        }}
      >
        <span className="tabular-nums">
          Authorized revisions: <strong style={{ color: "var(--cb-palette-text-primary)" }}>{authorizedCount}</strong>
        </span>
        <span aria-hidden="true">·</span>
        <span className="tabular-nums">
          Excluded competitor writes:{" "}
          <strong style={{ color: "var(--cb-palette-text-primary)" }}>{competitorCount}</strong>
        </span>
      </Box>
      {!hasTerminal || calendarComplete !== true ? (
        <Box
          role="status"
          sx={{
            ...semanticSurfaceSx("review"),
            display: "flex",
            alignItems: "flex-start",
            gap: 1,
            borderRadius: "10px",
            border: "1px solid",
            px: 1.5,
            py: 1,
            fontSize: "0.75rem",
          }}
        >
          <WarningAmberRoundedIcon aria-hidden="true" sx={{ fontSize: 16, mt: 0.25, flexShrink: 0 }} />
          <Box>
            <Typography variant="body2" component="p" sx={{ fontWeight: 600 }}>
              Terminal snapshot missing — booking outcome unverified.
            </Typography>
            <Typography variant="caption" component="p" sx={{ display: "block", mt: 0.25 }}>
              {calendarComplete === false
                ? "Calendar evidence is marked incomplete (evidence_completeness.calendar = false)."
                : calendarComplete === undefined
                  ? "Calendar evidence completeness flag is missing."
                  : "Calendar evidence is marked complete but no calendar.terminal_snapshot event is present."}
            </Typography>
          </Box>
        </Box>
      ) : null}
      {events.length === 0 ? (
        <LaneEmpty message="No calendar ledger events recorded in this trace." />
      ) : (
        <Box component="ol" sx={{ display: "grid", gap: 1, m: 0, p: 0, listStyle: "none" }}>
          {events.map((event) => {
            const highlighted = highlightKey === `${attempt.attempt_id}:${event.event_id}`;
            if (event.type === "calendar.revision_committed") {
              const actor = payloadString(event.payload, "actor");
              const action = payloadString(event.payload, "action");
              const isCompetitor = actor === "competitor";
              const isAuthorized = actor === "calendar_simulator";
              return (
                <EventRow
                  key={event.event_id}
                  attempt={attempt}
                  event={event}
                  highlighted={highlighted}
                >
                  <Box
                    sx={{
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: 0.75,
                      ...(isCompetitor
                        ? {
                            mx: -0.5,
                            px: 0.5,
                            py: 0.5,
                            borderRadius: "4px",
                            color: "var(--cb-palette-competitor-main)",
                            backgroundImage:
                              "repeating-linear-gradient(135deg, rgb(var(--cb-palette-competitor-mainChannel) / 0.14) 0, rgb(var(--cb-palette-competitor-mainChannel) / 0.14) 6px, transparent 6px, transparent 12px)",
                          }
                        : {}),
                    }}
                  >
                    <EventChip
                      label={
                        isCompetitor
                          ? "Excluded competitor write · competitor"
                          : isAuthorized
                            ? "Authorized · calendar_simulator"
                            : `Unknown actor · ${actor ?? "missing"}`
                      }
                      tone={isCompetitor ? "competitor" : isAuthorized ? "pass" : "review"}
                      dashed={!isAuthorized}
                    />
                    <EventChip label={event.type} mono />
                  </Box>
                  <Box
                    component="dl"
                    sx={{
                      mt: 1,
                      display: "grid",
                      gridTemplateColumns: "auto 1fr",
                      columnGap: 1,
                      rowGap: 0.25,
                      m: 0,
                      fontSize: "0.75rem",
                    }}
                  >
                    <Typography component="dt" variant="caption" color="text.secondary">
                      booking
                    </Typography>
                    <Box component="dd" sx={{ m: 0, fontFamily: monoTextSx.fontFamily }}>
                      {payloadString(event.payload, "booking_id") ?? "—"}
                    </Box>
                    <Typography component="dt" variant="caption" color="text.secondary">
                      action
                    </Typography>
                    <Box component="dd" sx={{ m: 0, fontFamily: monoTextSx.fontFamily }}>
                      {action ?? "—"}
                    </Box>
                    <Typography component="dt" variant="caption" color="text.secondary">
                      revision
                    </Typography>
                    <Box
                      component="dd"
                      className="tabular-nums"
                      sx={{ m: 0, fontFamily: monoTextSx.fontFamily }}
                    >
                      {formatNullableNumber(payloadNumber(event.payload, "previous_revision"))} →{" "}
                      {formatNullableNumber(payloadNumber(event.payload, "revision"))}
                    </Box>
                    <Typography component="dt" variant="caption" color="text.secondary">
                      slot
                    </Typography>
                    <Box component="dd" sx={{ m: 0, fontFamily: monoTextSx.fontFamily }}>
                      {payloadString(event.payload, "previous_slot_id") ?? "none"} →{" "}
                      {payloadString(event.payload, "slot_id") ?? "—"}
                    </Box>
                    <Typography component="dt" variant="caption" color="text.secondary">
                      request_key
                    </Typography>
                    <Box
                      component="dd"
                      sx={{
                        m: 0,
                        fontFamily: monoTextSx.fontFamily,
                        wordBreak: "break-all",
                      }}
                    >
                      {payloadString(event.payload, "request_key") ?? "—"}
                    </Box>
                    <Typography component="dt" variant="caption" color="text.secondary">
                      intent
                    </Typography>
                    <Box
                      component="dd"
                      sx={{
                        m: 0,
                        fontFamily: monoTextSx.fontFamily,
                        wordBreak: "break-all",
                      }}
                    >
                      {payloadString(event.payload, "intent_id") ?? "—"}
                    </Box>
                  </Box>
                  {isCompetitor ? (
                    <Typography
                      variant="caption"
                      sx={{ display: "block", mt: 0.75, color: "var(--cb-palette-competitor-main)" }}
                    >
                      Excluded from authorized revision count; competitor booking write is not
                      attributed to the caller intent.
                    </Typography>
                  ) : null}
                </EventRow>
              );
            }
            if (event.type === "calendar.slot_rejected") {
              return (
                <EventRow
                  key={event.event_id}
                  attempt={attempt}
                  event={event}
                  highlighted={highlighted}
                >
                  <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
                    <EventChip
                      label={`Slot rejected · ${payloadString(event.payload, "reason") ?? "SLOT_TAKEN"}`}
                      tone="review"
                    />
                    <EventChip
                      label={`slot: ${payloadString(event.payload, "slot_id") ?? "—"}`}
                      mono
                    />
                    <EventChip
                      label={`held by: ${payloadString(event.payload, "held_by_booking_id") ?? "—"}`}
                      mono
                    />
                  </Box>
                  <Box
                    component="dl"
                    sx={{
                      mt: 1,
                      display: "grid",
                      gridTemplateColumns: "auto 1fr",
                      columnGap: 1,
                      rowGap: 0.25,
                      m: 0,
                      fontSize: "0.75rem",
                    }}
                  >
                    <Typography component="dt" variant="caption" color="text.secondary">
                      booking
                    </Typography>
                    <Box component="dd" sx={{ m: 0, fontFamily: monoTextSx.fontFamily }}>
                      {payloadString(event.payload, "booking_id") ?? "—"}
                    </Box>
                    <Typography component="dt" variant="caption" color="text.secondary">
                      previous slot
                    </Typography>
                    <Box component="dd" sx={{ m: 0, fontFamily: monoTextSx.fontFamily }}>
                      {payloadString(event.payload, "previous_slot_id") ?? "—"} (revision{" "}
                      {formatNullableNumber(payloadNumber(event.payload, "previous_revision"))})
                    </Box>
                    <Typography component="dt" variant="caption" color="text.secondary">
                      request_key
                    </Typography>
                    <Box
                      component="dd"
                      sx={{
                        m: 0,
                        fontFamily: monoTextSx.fontFamily,
                        wordBreak: "break-all",
                      }}
                    >
                      {payloadString(event.payload, "request_key") ?? "—"}
                    </Box>
                  </Box>
                </EventRow>
              );
            }
            if (event.type === "calendar.read_back") {
              const found = payloadBoolean(event.payload, "found");
              return (
                <EventRow
                  key={event.event_id}
                  attempt={attempt}
                  event={event}
                  highlighted={highlighted}
                >
                  <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
                    <EventChip
                      label={`Read back · found ${found === null ? "missing" : String(found)}`}
                      tone={found ? "pass" : "review"}
                    />
                    <EventChip
                      label={`slot: ${payloadString(event.payload, "slot_id") ?? "none"}`}
                      mono
                    />
                  </Box>
                  <Box
                    component="dl"
                    sx={{
                      mt: 1,
                      display: "grid",
                      gridTemplateColumns: "auto 1fr",
                      columnGap: 1,
                      rowGap: 0.25,
                      m: 0,
                      fontSize: "0.75rem",
                    }}
                  >
                    <Typography component="dt" variant="caption" color="text.secondary">
                      matched revision
                    </Typography>
                    <Box
                      component="dd"
                      className="tabular-nums"
                      sx={{ m: 0, fontFamily: monoTextSx.fontFamily }}
                    >
                      {formatNullableNumber(payloadNumber(event.payload, "revision"))}
                    </Box>
                    <Typography component="dt" variant="caption" color="text.secondary">
                      current state
                    </Typography>
                    <Box component="dd" sx={{ m: 0, fontFamily: monoTextSx.fontFamily }}>
                      {payloadString(event.payload, "current_slot_id") ?? "—"} (revision{" "}
                      {formatNullableNumber(payloadNumber(event.payload, "current_revision"))})
                    </Box>
                    <Typography component="dt" variant="caption" color="text.secondary">
                      request_key
                    </Typography>
                    <Box
                      component="dd"
                      sx={{
                        m: 0,
                        fontFamily: monoTextSx.fontFamily,
                        wordBreak: "break-all",
                      }}
                    >
                      {payloadString(event.payload, "request_key") ?? "—"}
                    </Box>
                  </Box>
                </EventRow>
              );
            }
            if (event.type === "calendar.terminal_snapshot") {
              return (
                <EventRow
                  key={event.event_id}
                  attempt={attempt}
                  event={event}
                  highlighted={highlighted}
                >
                  <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
                    <EventChip label="Terminal snapshot" tone="pass" />
                    <EventChip
                      label={`slot: ${payloadString(event.payload, "slot_id") ?? "—"}`}
                      mono
                    />
                    <EventChip
                      label={`revision ${formatNullableNumber(payloadNumber(event.payload, "revision"))}`}
                    />
                  </Box>
                  <Typography
                    variant="caption"
                    sx={{
                      display: "block",
                      mt: 0.75,
                      fontFamily: monoTextSx.fontFamily,
                      wordBreak: "break-all",
                      color: "text.secondary",
                    }}
                  >
                    {payloadString(event.payload, "booking_id") ?? "—"} ·{" "}
                    {payloadString(event.payload, "start_utc") ?? "—"} →{" "}
                    {payloadString(event.payload, "end_utc") ?? "—"}
                  </Typography>
                </EventRow>
              );
            }
            return (
              <EventRow
                key={event.event_id}
                attempt={attempt}
                event={event}
                highlighted={highlighted}
              >
                <EventChip label={event.type} />
              </EventRow>
            );
          })}
        </Box>
      )}
    </Box>
  );
}

export interface LanePanelProps {
  title: string;
  subtitle?: string;
  accentTone?: "pass" | "review" | "prov-scripted" | "neutral";
  children: ReactNode;
}

export function LanePanel({ title, subtitle, accentTone = "neutral", children }: LanePanelProps) {
  const headerTone =
    accentTone === "pass"
      ? "var(--cb-palette-pass-main)"
      : accentTone === "review"
        ? "var(--cb-palette-review-main)"
        : accentTone === "prov-scripted"
          ? "var(--cb-palette-prov-scripted-main)"
          : "var(--cb-palette-text-primary)";
  return (
    <Box
      component="section"
      aria-label={title}
      sx={{
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
        borderRadius: "8px",
        border: "1px solid var(--cb-palette-divider)",
        backgroundColor: "var(--cb-palette-background-paper)",
        overflow: "hidden",
      }}
    >
      <Box
        component="header"
        sx={{
          borderBottom: "1px solid var(--cb-palette-divider)",
          backgroundColor: "var(--cb-palette-surfaceSubtle-main)",
          px: 1.5,
          py: 1,
        }}
      >
        <Typography component="h3" variant="subtitle2" sx={{ fontWeight: 600, color: headerTone }}>
          {title}
        </Typography>
        {subtitle ? (
          <Typography variant="caption" color="text.secondary" sx={{ display: "block" }}>
            {subtitle}
          </Typography>
        ) : null}
      </Box>
      <Box sx={{ height: 430, minWidth: 0, overflowY: "auto", p: 1.25 }}>{children}</Box>
    </Box>
  );
}

export interface FindingsClaimsPanelProps {
  attempt: LoadedAttempt | null;
  notes: NotesDocument;
  onNotesChange: (doc: NotesDocument) => void;
  onCitationClick: (eventId: string, attempt: LoadedAttempt | null) => void;
  sideBySide?: boolean;
}

export function FindingsClaimsPanel({
  attempt,
  notes,
  onNotesChange,
  onCitationClick,
  sideBySide = false,
}: FindingsClaimsPanelProps) {
  if (!attempt) {
    return (
      <Box
        sx={{
          ...semanticSurfaceSx("review"),
          borderRadius: "10px",
          border: "1px dashed",
          px: 1.5,
          py: 2,
          fontSize: "0.8125rem",
        }}
      >
        This attempt is missing from the run; findings and claim audit are unavailable.
      </Box>
    );
  }
  const findings: Finding[] = attempt.evaluation?.findings ?? [];
  const malformed = malformedClaimRows(attempt);
  return (
    <Box
      sx={{
        display: "grid",
        gap: 2,
        gridTemplateColumns: sideBySide ? { xs: "1fr", lg: "1fr 1fr" } : "1fr",
        alignItems: "start",
        minWidth: 0,
      }}
    >
      <Box component="section" aria-label="Evaluator findings" sx={{ display: "grid", gap: 1, minWidth: 0 }}>
        <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
          <Typography component="h3" variant="subtitle1" sx={{ fontWeight: 600 }}>
            Evaluator findings
          </Typography>
          {attempt.evaluation ? (
            <Chip
              label={attempt.evaluation.verdict}
              sx={semanticChipSx(verdictTone(attempt.evaluation.verdict))}
            />
          ) : (
            <Chip label="findings unavailable" sx={semanticChipSx("review", true)} />
          )}
          <Box
            component="span"
            sx={{ ...monoTextSx, fontSize: "0.6875rem", color: "text.secondary" }}
          >
            {attempt.attempt_id}
          </Box>
        </Box>
        {!attempt.evaluation ? (
          <Box
            sx={{
              ...semanticSurfaceSx("review"),
              borderRadius: "10px",
              border: "1px solid",
              px: 1.5,
              py: 1,
              fontSize: "0.75rem",
            }}
          >
            Saved findings file is missing or invalid for this attempt; the evaluator verdict is
            unavailable.
          </Box>
        ) : findings.length === 0 ? (
          <Typography variant="caption" color="text.secondary">
            No findings recorded.
          </Typography>
        ) : (
          findings.map((finding, index) => (
            <Box
              component="article"
              key={`${finding.rule_id}-${index}`}
              sx={{
                borderRadius: "10px",
                border: "1px solid var(--cb-palette-divider)",
                backgroundColor: "var(--cb-palette-background-paper)",
                p: 1.5,
                minWidth: 0,
              }}
            >
              <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
                <Box
                  component="span"
                  sx={{ ...monoTextSx, fontSize: "0.75rem", fontWeight: 600 }}
                >
                  {finding.rule_id}
                </Box>
                <Chip label={`rule_version ${finding.rule_version}`} />
                <Chip
                  label={finding.verdict}
                  sx={semanticChipSx(verdictTone(finding.verdict))}
                />
                <Chip
                  label={`severity: ${finding.severity}`}
                  sx={semanticChipSx(severityTone(finding.severity))}
                />
              </Box>
              <Typography variant="body2" sx={{ mt: 1, lineHeight: 1.55 }}>
                {finding.reason}
              </Typography>
              {finding.quote ? (
                <Box
                  component="blockquote"
                  sx={{
                    mt: 1,
                    ml: 0,
                    borderLeft: "2px solid var(--cb-palette-divider)",
                    pl: 1,
                    fontSize: "0.75rem",
                    fontStyle: "italic",
                    color: "text.secondary",
                  }}
                >
                  “{finding.quote}”
                </Box>
              ) : null}
              <Box sx={{ mt: 1, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                  Cited events:
                </Typography>
                {finding.citations.length === 0 ? (
                  <Typography variant="caption" color="text.secondary">
                    none
                  </Typography>
                ) : (
                  finding.citations.map((eventId) => (
                    <CitationButton
                      key={eventId}
                      eventId={eventId}
                      attempt={attempt}
                      onCitationClick={onCitationClick}
                    />
                  ))
                )}
              </Box>
              <EntityNoteField
                label={`Note on finding ${finding.rule_id}`}
                noteKey={findingNoteKey(attempt.attempt_id, finding.rule_id)}
                notes={notes}
                onNotesChange={onNotesChange}
              />
            </Box>
          ))
        )}
      </Box>

      <Box
        component="section"
        aria-label="Claim record and claim audit"
        sx={{ display: "grid", gap: 1, minWidth: 0 }}
      >
        <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
          <Typography component="h3" variant="subtitle1" sx={{ fontWeight: 600 }}>
            Claim record &amp; claim audit
          </Typography>
          {attempt.claims ? (
            <Chip
              label={`${attempt.claims.extractor_id}@${attempt.claims.extractor_version}`}
              sx={{ fontFamily: monoTextSx.fontFamily }}
            />
          ) : (
            <Chip label="claims missing" sx={semanticChipSx("review", true)} />
          )}
          {attempt.audit ? (
            <Chip
              label={`audit: ${attempt.audit.verdict}`}
              sx={semanticChipSx(claimVerdictTone(attempt.audit.verdict))}
            />
          ) : (
            <Chip label="audit missing" sx={semanticChipSx("review", true)} />
          )}
        </Box>

        {!attempt.claims ? (
          <Box
            sx={{
              ...semanticSurfaceSx("review"),
              borderRadius: "10px",
              border: "1px solid",
              px: 1.5,
              py: 1,
              fontSize: "0.75rem",
            }}
          >
            Claim record is missing for this attempt; claim spans and audit summary are
            unavailable.
          </Box>
        ) : attempt.parsedClaims.filter((row) => row.valid).length === 0 &&
          malformed.length === 0 ? (
          <Typography variant="caption" color="text.secondary">
            Claim record contains no extracted claims.
          </Typography>
        ) : (
          <Box sx={{ display: "grid", gap: 0.75 }}>
            {attempt.parsedClaims.map((row) => {
              if (!row.valid || !row.claim) {
                return (
                  <Box
                    key={`malformed-${row.index}`}
                    sx={{
                      ...semanticSurfaceSx("review"),
                      borderRadius: "10px",
                      border: "1px solid",
                      px: 1.5,
                      py: 1,
                      fontSize: "0.75rem",
                    }}
                  >
                    <Typography variant="body2" component="p" sx={{ fontWeight: 600 }}>
                      Malformed claim row #{row.index}
                    </Typography>
                    <Typography variant="caption" component="p" sx={{ display: "block", mt: 0.25 }}>
                      {row.error ?? "Invalid claim shape."}
                    </Typography>
                    <Box
                      component="pre"
                      sx={{
                        mt: 0.5,
                        mb: 0,
                        fontFamily: monoTextSx.fontFamily,
                        fontSize: "0.625rem",
                        whiteSpace: "pre-wrap",
                        overflowX: "auto",
                      }}
                    >
                      {safeStringify(row.raw)}
                    </Box>
                  </Box>
                );
              }
              const claim = row.claim;
              const auditResult = attempt.audit?.results.find(
                (result) => result.claim_id === claim.claim_id,
              );
              return (
                <Box
                  component="article"
                  key={`${claim.claim_id}-${row.index}`}
                  sx={{
                    borderRadius: "10px",
                    border: "1px solid var(--cb-palette-divider)",
                    backgroundColor: "var(--cb-palette-background-paper)",
                    p: 1.25,
                    minWidth: 0,
                  }}
                >
                  <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
                    <Box
                      component="span"
                      sx={{ ...monoTextSx, fontSize: "0.75rem", fontWeight: 600 }}
                    >
                      {claim.claim_id}
                    </Box>
                    <Chip label={claim.kind} sx={{ fontFamily: monoTextSx.fontFamily }} />
                    <Chip
                      label={`slot: ${claim.slot_id}`}
                      sx={{ fontFamily: monoTextSx.fontFamily }}
                    />
                    <Chip
                      label={`[${claim.start}, ${claim.end}) code points`}
                      className="tabular-nums"
                    />
                    {auditResult ? (
                      <Chip
                        label={auditResult.verdict}
                        sx={semanticChipSx(claimVerdictTone(auditResult.verdict))}
                      />
                    ) : null}
                  </Box>
                  <Typography variant="body2" sx={{ mt: 0.75 }}>
                    Quote:{" "}
                    <Box component="span" sx={{ fontFamily: monoTextSx.fontFamily }}>
                      “{claim.quote}”
                    </Box>
                  </Typography>
                  <Box sx={{ mt: 0.75, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
                    <Typography variant="caption" color="text.secondary">
                      Event:
                    </Typography>
                    <CitationButton
                      eventId={claim.event_id}
                      attempt={attempt}
                      onCitationClick={onCitationClick}
                    />
                  </Box>
                </Box>
              );
            })}
          </Box>
        )}

        {!attempt.audit ? (
          <Box
            sx={{
              ...semanticSurfaceSx("review"),
              borderRadius: "10px",
              border: "1px solid",
              px: 1.5,
              py: 1,
              fontSize: "0.75rem",
            }}
          >
            Claim audit is missing for this attempt.
          </Box>
        ) : (
          <Box sx={{ display: "grid", gap: 1 }}>
            <Typography variant="body2" color="text.secondary">
              Audit verdict:{" "}
              <Box component="span" sx={{ fontWeight: 600, color: "text.primary" }}>
                {attempt.audit.verdict}
              </Box>{" "}
              — {attempt.audit.reason || "No summary reason recorded."}
            </Typography>
            {attempt.audit.results.length === 0 ? (
              <Typography variant="caption" color="text.secondary">
                Claim audit returned no claim results.
              </Typography>
            ) : (
              attempt.audit.results.map((result, index) => (
                <AuditResultCard
                  key={`${result.claim_id ?? "row"}-${index}`}
                  result={result}
                  index={index}
                  attempt={attempt}
                  notes={notes}
                  onNotesChange={onNotesChange}
                  onCitationClick={onCitationClick}
                />
              ))
            )}
          </Box>
        )}
      </Box>
    </Box>
  );
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

interface AuditResultCardProps {
  result: ClaimAuditResult;
  index: number;
  attempt: LoadedAttempt;
  notes: NotesDocument;
  onNotesChange: (doc: NotesDocument) => void;
  onCitationClick: (eventId: string, attempt: LoadedAttempt | null) => void;
}

function AuditResultCard({
  result,
  index,
  attempt,
  notes,
  onNotesChange,
  onCitationClick,
}: AuditResultCardProps) {
  const claimKeyId = result.claim_id ?? `row-${index}`;
  return (
    <Box
      component="article"
      sx={{
        borderRadius: "10px",
        border: "1px solid var(--cb-palette-divider)",
        backgroundColor: "var(--cb-palette-background-paper)",
        p: 1.5,
        minWidth: 0,
      }}
    >
      <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
        <Chip label={result.verdict} sx={semanticChipSx(claimVerdictTone(result.verdict))} />
        <Box component="span" sx={{ ...monoTextSx, fontSize: "0.75rem", fontWeight: 600 }}>
          {result.claim_id ?? "(no claim_id)"}
        </Box>
        {result.kind ? (
          <Chip label={result.kind} sx={{ fontFamily: monoTextSx.fontFamily }} />
        ) : null}
        {result.slot_id ? (
          <Chip label={`slot: ${result.slot_id}`} sx={{ fontFamily: monoTextSx.fontFamily }} />
        ) : null}
        {result.start !== null && result.end !== null ? (
          <Chip label={`[${result.start}, ${result.end}) code points`} className="tabular-nums" />
        ) : null}
      </Box>
      <Typography variant="body2" sx={{ mt: 1, lineHeight: 1.55 }}>
        {result.reason}
      </Typography>
      {result.claimed_quote || result.quote ? (
        <Box component="dl" sx={{ mt: 1, display: "grid", gap: 0.5, m: 0, fontSize: "0.75rem" }}>
          {result.claimed_quote ? (
            <div>
              <Typography component="dt" variant="caption" color="text.secondary" sx={{ display: "inline" }}>
                Claimed quote:{" "}
              </Typography>
              <Box
                component="dd"
                sx={{ display: "inline", m: 0, fontFamily: monoTextSx.fontFamily }}
              >
                “{result.claimed_quote}”
              </Box>
            </div>
          ) : null}
          {result.quote ? (
            <div>
              <Typography component="dt" variant="caption" color="text.secondary" sx={{ display: "inline" }}>
                Grounded quote:{" "}
              </Typography>
              <Box
                component="dd"
                sx={{ display: "inline", m: 0, fontFamily: monoTextSx.fontFamily }}
              >
                “{result.quote}”
              </Box>
            </div>
          ) : null}
        </Box>
      ) : null}
      <Box sx={{ mt: 1, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.75 }}>
        {result.event_id ? (
          <>
            <Typography variant="caption" color="text.secondary">
              Event:
            </Typography>
            <CitationButton
              eventId={result.event_id}
              attempt={attempt}
              onCitationClick={onCitationClick}
            />
          </>
        ) : null}
        {result.citations.length > 0 ? (
          <>
            <Typography variant="caption" color="text.secondary">
              Citations:
            </Typography>
            {result.citations.map((eventId) => (
              <CitationButton
                key={eventId}
                eventId={eventId}
                attempt={attempt}
                onCitationClick={onCitationClick}
              />
            ))}
          </>
        ) : (
          <Typography variant="caption" color="text.secondary">
            No event citations
          </Typography>
        )}
      </Box>
      <EntityNoteField
        label={`Note on claim ${claimKeyId}`}
        noteKey={claimNoteKey(attempt.attempt_id, claimKeyId)}
        notes={notes}
        onNotesChange={onNotesChange}
      />
    </Box>
  );
}

export type LaneKind = "conversation" | "transport" | "ledger";

export function LaneContentByLane({
  lane,
  attempt,
  highlightKey,
}: {
  lane: LaneKind;
  attempt: LoadedAttempt;
  highlightKey: string | null;
}) {
  if (lane === "conversation") {
    return <ConversationLane attempt={attempt} highlightKey={highlightKey} />;
  }
  if (lane === "transport") {
    return <TransportLane attempt={attempt} highlightKey={highlightKey} />;
  }
  return <LedgerLane attempt={attempt} highlightKey={highlightKey} />;
}

export interface SideBySidePair {
  baseline: LoadedAttempt | null;
  candidate: LoadedAttempt | null;
}

export function SideBySideLaneGrid({
  lane,
  pair,
  highlightKey,
}: {
  lane: LaneKind;
  pair: SideBySidePair;
  highlightKey: string | null;
}) {
  const rows: Array<{ label: string; attempt: LoadedAttempt | null }> = [
    { label: "Baseline", attempt: pair.baseline },
    { label: "Candidate", attempt: pair.candidate },
  ];
  return (
    <Box
      sx={{
        display: "grid",
        gap: 1.5,
        gridTemplateColumns: { xs: "1fr", lg: "1fr 1fr" },
        minWidth: 0,
      }}
    >
      {rows.map(({ label, attempt }) => (
        <Box key={label} sx={{ display: "grid", gap: 1, minWidth: 0 }}>
          <Typography
            component="h4"
            variant="overline"
            sx={{ color: "text.secondary", display: "flex", flexWrap: "wrap", gap: 1 }}
          >
            {label}
            {attempt ? (
              <Box
                component="span"
                sx={{
                  fontFamily: monoTextSx.fontFamily,
                  fontWeight: 400,
                  letterSpacing: 0,
                  textTransform: "none",
                }}
              >
                {attempt.attempt_id}
              </Box>
            ) : null}
          </Typography>
          {attempt ? (
            <LaneContentByLane lane={lane} attempt={attempt} highlightKey={highlightKey} />
          ) : (
            <Box
              sx={{
                ...semanticSurfaceSx("review"),
                borderRadius: "10px",
                border: "1px dashed",
                px: 1.5,
                py: 2,
                fontSize: "0.75rem",
              }}
            >
              {label} attempt is missing for this trial key.
            </Box>
          )}
        </Box>
      ))}
    </Box>
  );
}

export function MissingAttemptNotice({ label }: { label: string }) {
  return (
    <Box
      sx={{
        ...semanticSurfaceSx("review"),
        display: "flex",
        alignItems: "flex-start",
        gap: 1,
        borderRadius: "10px",
        border: "1px solid",
        px: 1.5,
        py: 1.5,
        fontSize: "0.8125rem",
      }}
    >
      <WarningAmberRoundedIcon aria-hidden="true" sx={{ fontSize: 18, mt: 0.25, flexShrink: 0 }} />
      <Box>
        <Typography variant="body2" component="p" sx={{ fontWeight: 600 }}>
          {label} attempt is missing for this trial key.
        </Typography>
        <Typography variant="caption" component="p" sx={{ display: "block", mt: 0.25 }}>
          The pair is classified as Missing Pair; completed side evidence is shown when available.
        </Typography>
      </Box>
    </Box>
  );
}

export function CompletenessCheckIcon({ ok }: { ok: boolean }) {
  return ok ? (
    <CheckCircleRoundedIcon aria-hidden="true" sx={{ fontSize: 14 }} />
  ) : (
    <WarningAmberRoundedIcon aria-hidden="true" sx={{ fontSize: 14 }} />
  );
}
