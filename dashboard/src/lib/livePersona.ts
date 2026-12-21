/**
 * Pure state machine mapping the Live Agent Test conversation phase, tool
 * activity, `agent_reaction`, and evaluator/claim-audit/sandbox verdicts to a
 * Visi `PersonaExpression`.
 *
 * The persona only reflects live session state; it never alters posted verdicts
 * or claim audits.
 */
import type { AccentName, Activity, FeelingName } from "visi-react";
import {
  PERSONA_FEELING_LABELS,
  TALK_ACCENT_POOL,
  type PersonaExpression,
} from "./persona";
import type { TurnResult } from "./liveApi";

export type LiveConversationPhase =
  | "idle"
  | "listening"
  | "thinking"
  | "working"
  | "speaking"
  | "error";

export const LIVE_CONVERSATION_PHASES: ReadonlyArray<LiveConversationPhase> = [
  "idle",
  "listening",
  "thinking",
  "working",
  "speaking",
  "error",
];

export const LIVE_PHASE_LABELS: Readonly<Record<LiveConversationPhase, string>> = {
  idle: "Idle",
  listening: "Listening",
  thinking: "Thinking",
  working: "Working",
  speaking: "Speaking",
  error: "Error",
};

export type LiveVerdict = "Pass" | "Fail" | "Contradiction" | "Match" | "Error" | "Review";

export interface LiveAgentReactionInput {
  readonly feeling?: string | null;
  readonly activity?: string | null;
  readonly reason?: string | null;
}

export interface LivePersonaInput {
  readonly phase: LiveConversationPhase;
  readonly activeTools?: ReadonlyArray<string> | null;
  readonly agentReaction?: LiveAgentReactionInput | null;
  readonly verdict?: LiveVerdict | string | null;
  readonly auditVerdict?: string | null;
  readonly sandboxVerdict?: string | null;
  readonly ruleIds?: ReadonlyArray<string> | null;
  /** Monotonic reply counter used to rotate `TALK_ACCENT_POOL`. */
  readonly talkNonce?: number;
}

const SPEAKING_VERDICTS = new Set([
  "Pass",
  "Fail",
  "Contradiction",
  "Match",
  "Error",
  "Review",
]);

export function normalizeLiveVerdict(value: string | null | undefined): LiveVerdict | null {
  if (!value) return null;
  return SPEAKING_VERDICTS.has(value) ? (value as LiveVerdict) : null;
}

function pickTalkAccent(talkNonce: number): AccentName {
  const length = TALK_ACCENT_POOL.length;
  if (length === 0) return "soft-nod";
  const normalized = Number.isFinite(talkNonce) ? Math.abs(Math.trunc(talkNonce)) : 0;
  return TALK_ACCENT_POOL[normalized % length] ?? TALK_ACCENT_POOL[0] ?? "soft-nod";
}

function feelingFromReaction(reaction: LiveAgentReactionInput | null | undefined): FeelingName {
  const raw = reaction?.feeling?.trim().toLowerCase() ?? "";
  switch (raw) {
    case "warm":
    case "calm":
    case "docile":
    case "neutral":
      return "warm";
    case "unsure":
    case "curious":
      return "unsure";
    case "startled":
    case "angry":
    case "delighted":
    case "disdainful":
      return "startled";
    case "deflated":
      return "deflated";
    default:
      return "warm";
  }
}

function speakingExpression(input: LivePersonaInput): PersonaExpression {
  const verdict = normalizeLiveVerdict(input.verdict);
  const auditVerdict = normalizeLiveVerdict(input.auditVerdict);
  const sandboxVerdict = normalizeLiveVerdict(input.sandboxVerdict);
  const ruleIds = input.ruleIds ?? [];
  const hasCriticalContradictionRule =
    ruleIds.includes("false_confirmation") || ruleIds.includes("duplicate_mutation");

  let feeling: FeelingName;
  if (
    auditVerdict === "Contradiction" ||
    sandboxVerdict === "Contradiction" ||
    verdict === "Contradiction"
  ) {
    feeling = "startled";
  } else if (verdict === "Error" || auditVerdict === "Error" || sandboxVerdict === "Error") {
    feeling = "startled";
  } else if (verdict === "Fail") {
    feeling = hasCriticalContradictionRule ? "startled" : "deflated";
  } else if (
    verdict === "Pass" ||
    verdict === "Match" ||
    auditVerdict === "Match" ||
    sandboxVerdict === "Match"
  ) {
    feeling = "warm";
  } else if (
    verdict === "Review" ||
    auditVerdict === "Review" ||
    sandboxVerdict === "Review"
  ) {
    feeling = "unsure";
  } else {
    feeling = feelingFromReaction(input.agentReaction);
  }

  return {
    feeling,
    activity: "speaking",
    accent: pickTalkAccent(input.talkNonce ?? 0),
  };
}

/**
 * Derives the Visi expression for the current live conversation state.
 *
 * - idle -> calm / idle
 * - listening -> curious / listening
 * - thinking -> curious / thinking (or curious / working when tool activity is active)
 * - working -> curious / working
 * - error -> startled / idle
 * - speaking -> speaking with warm / unsure / startled / deflated and a
 *   `TALK_ACCENT_POOL` accent.
 */
export function deriveLivePersonaExpression(input: LivePersonaInput): PersonaExpression {
  const activeTools = input.activeTools ?? [];
  switch (input.phase) {
    case "listening":
      return { feeling: "curious", activity: "listening", accent: null };
    case "thinking":
      return activeTools.length > 0
        ? { feeling: "curious", activity: "working", accent: null }
        : { feeling: "curious", activity: "thinking", accent: null };
    case "working":
      return { feeling: "curious", activity: "working", accent: null };
    case "speaking":
      return speakingExpression(input);
    case "error":
      return { feeling: "startled", activity: "idle", accent: null };
    case "idle":
    default:
      return { feeling: "calm", activity: "idle", accent: null };
  }
}

export interface LiveVerdictSignals {
  readonly verdict: LiveVerdict | null;
  readonly auditVerdict: LiveVerdict | null;
  readonly sandboxVerdict: LiveVerdict | null;
  readonly ruleIds: ReadonlyArray<string>;
}

/**
 * Extracts the authoritative (or clearly-labeled simulated) verdict signals
 * from one live turn result for both the audit card and the persona state
 * machine. For `free-sandbox`, `sandbox_claim_check.verdict === "None"` is
 * treated as no verdict.
 */
export function extractLiveVerdictSignals(
  turn: Pick<TurnResult, "evaluation" | "audit" | "sandbox_claim_check"> | null | undefined,
): LiveVerdictSignals {
  if (!turn) {
    return { verdict: null, auditVerdict: null, sandboxVerdict: null, ruleIds: [] };
  }
  const evaluation = turn.evaluation ?? null;
  const audit = turn.audit ?? null;
  const sandbox = turn.sandbox_claim_check ?? null;
  const ruleIds = evaluation?.findings.map((finding) => finding.rule_id) ?? [];
  const auditVerdict = normalizeLiveVerdict(audit?.verdict ?? null);
  const sandboxVerdict =
    sandbox && sandbox.verdict !== "None" ? normalizeLiveVerdict(sandbox.verdict) : null;
  const verdict =
    normalizeLiveVerdict(evaluation?.verdict ?? null) ??
    sandboxVerdict ??
    auditVerdict;
  return { verdict, auditVerdict, sandboxVerdict, ruleIds };
}

export function liveFeelingLabel(expression: PersonaExpression): string {
  return PERSONA_FEELING_LABELS[expression.feeling] ?? expression.feeling;
}

export function liveActivityLabel(activity: Activity): string {
  switch (activity) {
    case "idle":
      return "Idle";
    case "listening":
      return "Listening";
    case "thinking":
      return "Thinking";
    case "working":
      return "Working";
    case "speaking":
      return "Speaking";
  }
}
