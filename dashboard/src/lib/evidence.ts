import type { LoadedAttempt } from "./reader";
import type {
  ClaimAuditResult,
  ClaimVerdict,
  ParsedClaimRow,
  TraceEvent,
} from "./schemas";

export function payloadString(
  payload: Record<string, unknown>,
  key: string,
): string | null {
  const value = payload[key];
  return typeof value === "string" ? value : null;
}

export function payloadNumber(
  payload: Record<string, unknown>,
  key: string,
): number | null {
  const value = payload[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function payloadBoolean(
  payload: Record<string, unknown>,
  key: string,
): boolean | null {
  const value = payload[key];
  return typeof value === "boolean" ? value : null;
}

export function sanitizeDomId(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, "-");
}

export function eventRowDomId(attemptId: string, eventId: string): string {
  return `event-row-${sanitizeDomId(attemptId)}-${sanitizeDomId(eventId)}`;
}

export function attemptEventIds(attempt: LoadedAttempt | null): Set<string> {
  return new Set((attempt?.events ?? []).map((event) => event.event_id));
}

export function laneEvents(attempt: LoadedAttempt, source: "conversation" | "transport" | "calendar"): TraceEvent[] {
  return attempt.events
    .filter((event) => event.source === source)
    .slice()
    .sort((left, right) => {
      if (left.seq !== right.seq) return left.seq - right.seq;
      return left.offset_ms - right.offset_ms;
    });
}

export interface ClaimHighlightSpan {
  claim_id: string;
  event_id: string;
  start: number;
  end: number;
  quote: string | null;
  verdict: ClaimVerdict | null;
  reason: string | null;
  source: "claim" | "audit";
}

export function collectClaimSpans(attempt: LoadedAttempt): ClaimHighlightSpan[] {
  const resultsByClaimId = new Map<string, ClaimAuditResult>();
  for (const result of attempt.audit?.results ?? []) {
    if (result.claim_id && !resultsByClaimId.has(result.claim_id)) {
      resultsByClaimId.set(result.claim_id, result);
    }
  }
  const spans: ClaimHighlightSpan[] = [];
  const seenClaimIds = new Set<string>();
  for (const row of attempt.parsedClaims) {
    if (!row.valid || !row.claim) continue;
    const claim = row.claim;
    seenClaimIds.add(claim.claim_id);
    const auditResult = resultsByClaimId.get(claim.claim_id);
    spans.push({
      claim_id: claim.claim_id,
      event_id: claim.event_id,
      start: claim.start,
      end: claim.end,
      quote: claim.quote,
      verdict: auditResult?.verdict ?? null,
      reason: auditResult?.reason ?? null,
      source: "claim",
    });
  }
  for (const result of attempt.audit?.results ?? []) {
    if (result.claim_id && seenClaimIds.has(result.claim_id)) continue;
    if (result.event_id === null || result.start === null || result.end === null) continue;
    spans.push({
      claim_id: result.claim_id ?? "(unidentified claim)",
      event_id: result.event_id,
      start: result.start,
      end: result.end,
      quote: result.claimed_quote ?? result.quote,
      verdict: result.verdict,
      reason: result.reason,
      source: "audit",
    });
  }
  return spans;
}

export function malformedClaimRows(attempt: LoadedAttempt): ParsedClaimRow[] {
  return attempt.parsedClaims.filter((row) => !row.valid);
}

export function buildRawAttemptJson(attempt: LoadedAttempt): string {
  return JSON.stringify(
    {
      attempt_id: attempt.attempt_id,
      manifest: attempt.manifest,
      trace_events: attempt.events,
      findings: attempt.evaluation,
      claims: attempt.claims,
      claim_audit: attempt.audit,
    },
    null,
    2,
  );
}

export function claimAuditCountsText(audit: { match: number; contradiction: number; review: number } | null): string {
  if (!audit) return "Audit unavailable";
  return `${audit.match} Match / ${audit.contradiction} Contradiction / ${audit.review} Review`;
}
