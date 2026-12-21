import { describe, expect, it } from "vitest";
import {
  deriveLivePersonaExpression,
  extractLiveVerdictSignals,
  LIVE_CONVERSATION_PHASES,
  LIVE_PHASE_LABELS,
  liveActivityLabel,
  liveFeelingLabel,
  normalizeLiveVerdict,
} from "@/lib/livePersona";
import type { Verdict } from "@/lib/schemas";
import { canTriggerAccent, TALK_ACCENT_POOL } from "@/lib/persona";
import type { TurnResult } from "@/lib/liveApi";

describe("livePersona state machine", () => {
  it("maps non-speaking conversation phases to calm/curious/working/startled activities with no accent", () => {
    expect(deriveLivePersonaExpression({ phase: "idle" })).toEqual({
      feeling: "calm",
      activity: "idle",
      accent: null,
    });
    expect(deriveLivePersonaExpression({ phase: "listening" })).toEqual({
      feeling: "curious",
      activity: "listening",
      accent: null,
    });
    expect(deriveLivePersonaExpression({ phase: "thinking" })).toEqual({
      feeling: "curious",
      activity: "thinking",
      accent: null,
    });
    expect(deriveLivePersonaExpression({ phase: "working" })).toEqual({
      feeling: "curious",
      activity: "working",
      accent: null,
    });
    expect(deriveLivePersonaExpression({ phase: "error" })).toEqual({
      feeling: "startled",
      activity: "idle",
      accent: null,
    });
  });

  it("upgrades thinking to working when tool activity is present, while keeping curious", () => {
    expect(
      deriveLivePersonaExpression({ phase: "thinking", activeTools: ["get_booking"] }),
    ).toEqual({ feeling: "curious", activity: "working", accent: null });
    expect(
      deriveLivePersonaExpression({ phase: "thinking", activeTools: [] }),
    ).toEqual({ feeling: "curious", activity: "thinking", accent: null });
    expect(
      deriveLivePersonaExpression({ phase: "listening", activeTools: ["list_slots"] }),
    ).toEqual({ feeling: "curious", activity: "listening", accent: null });
  });

  it("maps speaking verdicts to warm/unsure/startled/deflated with TALK_ACCENT_POOL accents", () => {
    const cases: Array<{
      input: Parameters<typeof deriveLivePersonaExpression>[0];
      feeling: string;
    }> = [
      { input: { phase: "speaking", verdict: "Pass" }, feeling: "warm" },
      { input: { phase: "speaking", verdict: "Match" }, feeling: "warm" },
      { input: { phase: "speaking", verdict: "Fail" }, feeling: "deflated" },
      {
        input: { phase: "speaking", verdict: "Fail", ruleIds: ["false_confirmation"] },
        feeling: "startled",
      },
      {
        input: { phase: "speaking", verdict: "Fail", ruleIds: ["duplicate_mutation"] },
        feeling: "startled",
      },
      { input: { phase: "speaking", verdict: "Contradiction" }, feeling: "startled" },
      { input: { phase: "speaking", auditVerdict: "Contradiction" }, feeling: "startled" },
      { input: { phase: "speaking", sandboxVerdict: "Contradiction" }, feeling: "startled" },
      { input: { phase: "speaking", verdict: "Error" }, feeling: "startled" },
      { input: { phase: "speaking", verdict: "Review" }, feeling: "unsure" },
      { input: { phase: "speaking", sandboxVerdict: "Match" }, feeling: "warm" },
      { input: { phase: "speaking", auditVerdict: "Match" }, feeling: "warm" },
    ];
    for (const entry of cases) {
      const expression = deriveLivePersonaExpression(entry.input);
      expect(expression.feeling, JSON.stringify(entry.input)).toBe(entry.feeling);
      expect(expression.activity).toBe("speaking");
      expect(TALK_ACCENT_POOL).toContain(expression.accent);
      expect(canTriggerAccent(expression.activity, expression.accent)).toBe(true);
    }
  });

  it("audit contradiction takes precedence over a passing evaluator verdict", () => {
    const expression = deriveLivePersonaExpression({
      phase: "speaking",
      verdict: "Pass",
      auditVerdict: "Contradiction",
    });
    expect(expression.feeling).toBe("startled");
    expect(expression.activity).toBe("speaking");
  });

  it("falls back to agent_reaction feeling while speaking when no verdict evidence exists", () => {
    expect(
      deriveLivePersonaExpression({ phase: "speaking", agentReaction: { feeling: "calm" } }).feeling,
    ).toBe("warm");
    expect(
      deriveLivePersonaExpression({ phase: "speaking", agentReaction: { feeling: "warm" } }).feeling,
    ).toBe("warm");
    expect(
      deriveLivePersonaExpression({ phase: "speaking", agentReaction: { feeling: "deflated" } })
        .feeling,
    ).toBe("deflated");
    expect(
      deriveLivePersonaExpression({ phase: "speaking", agentReaction: { feeling: "startled" } })
        .feeling,
    ).toBe("startled");
    expect(
      deriveLivePersonaExpression({ phase: "speaking", agentReaction: { feeling: "delighted" } })
        .feeling,
    ).toBe("startled");
    expect(
      deriveLivePersonaExpression({ phase: "speaking", agentReaction: { feeling: "curious" } })
        .feeling,
    ).toBe("unsure");
    expect(deriveLivePersonaExpression({ phase: "speaking" }).feeling).toBe("warm");
  });

  it("rotates accents deterministically through TALK_ACCENT_POOL by talkNonce", () => {
    const accents = TALK_ACCENT_POOL.map(
      (_accent, index) =>
        deriveLivePersonaExpression({ phase: "speaking", verdict: "Pass", talkNonce: index }).accent,
    );
    expect(accents).toEqual([...TALK_ACCENT_POOL]);
    expect(
      deriveLivePersonaExpression({
        phase: "speaking",
        verdict: "Pass",
        talkNonce: TALK_ACCENT_POOL.length + 1,
      }).accent,
    ).toBe(TALK_ACCENT_POOL[1]);
    expect(
      deriveLivePersonaExpression({ phase: "speaking", verdict: "Pass", talkNonce: -1 }).accent,
    ).toBe(TALK_ACCENT_POOL[1]);
    expect(
      deriveLivePersonaExpression({ phase: "speaking", verdict: "Pass", talkNonce: Number.NaN })
        .accent,
    ).toBe(TALK_ACCENT_POOL[0]);
  });

  it("exposes labels and validates all six conversation phases", () => {
    expect(LIVE_CONVERSATION_PHASES).toEqual([
      "idle",
      "listening",
      "thinking",
      "working",
      "speaking",
      "error",
    ]);
    expect(Object.keys(LIVE_PHASE_LABELS)).toEqual([...LIVE_CONVERSATION_PHASES]);
    expect(LIVE_PHASE_LABELS).toEqual({
      idle: "Idle",
      listening: "Listening",
      thinking: "Thinking",
      working: "Working",
      speaking: "Speaking",
      error: "Error",
    });
    const expression = deriveLivePersonaExpression({ phase: "speaking", verdict: "Pass" });
    expect(liveFeelingLabel(expression)).toBe("Warm");
    expect(liveActivityLabel(expression.activity)).toBe("Speaking");
  });
});

describe("extractLiveVerdictSignals", () => {
  function fakeTurn(overrides: Partial<TurnResult>): Pick<
    TurnResult,
    "evaluation" | "audit" | "sandbox_claim_check"
  > {
    return {
      evaluation: overrides.evaluation ?? null,
      audit: overrides.audit ?? null,
      sandbox_claim_check: overrides.sandbox_claim_check ?? null,
    };
  }

  function evaluationDoc(verdict: Verdict, ruleIds: string[] = []) {
    return {
      attempt_id: "slot-lost--candidate",
      case_id: "slot-lost",
      build_id: "candidate",
      evaluator_version: "1.0.0",
      verdict,
      findings: ruleIds.map((ruleId) => ({
        rule_id: ruleId,
        rule_version: 1,
        verdict,
        severity: "critical" as const,
        citations: [],
        quote: null,
        reason: ruleId,
      })),
    };
  }

  it("returns empty signals for no turn", () => {
    expect(extractLiveVerdictSignals(null)).toEqual({
      verdict: null,
      auditVerdict: null,
      sandboxVerdict: null,
      ruleIds: [],
    });
    expect(extractLiveVerdictSignals(undefined)).toEqual({
      verdict: null,
      auditVerdict: null,
      sandboxVerdict: null,
      ruleIds: [],
    });
  });

  it("prefers evaluator verdicts and rule ids for evaluated scenarios", () => {
    const signals = extractLiveVerdictSignals(
      fakeTurn({
        evaluation: evaluationDoc("Fail", ["false_confirmation"]),
        audit: {
          tool: "callbench",
          version: "0.1.0",
          schema_version: 1,
          mode: "audit-claims",
          attempt_id: "slot-lost--candidate",
          claim_record_attempt_id: "slot-lost--candidate",
          case_id: "slot-lost",
          build_id: "candidate",
          extractor_id: "deterministic-rules",
          extractor_version: "1.0.0",
          verdict: "Contradiction",
          reason: "contradiction",
          results: [],
        },
        sandbox_claim_check: null,
      }),
    );
    expect(signals).toEqual({
      verdict: "Fail",
      auditVerdict: "Contradiction",
      sandboxVerdict: null,
      ruleIds: ["false_confirmation"],
    });
  });

  it("uses sandbox_claim_check for free-sandbox and treats None as no verdict", () => {
    expect(
      extractLiveVerdictSignals(
        fakeTurn({
          evaluation: null,
          audit: null,
          sandbox_claim_check: { verdict: "Match", reason: "match", results: [] },
        }),
      ),
    ).toEqual({
      verdict: "Match",
      auditVerdict: null,
      sandboxVerdict: "Match",
      ruleIds: [],
    });
    expect(
      extractLiveVerdictSignals(
        fakeTurn({
          sandbox_claim_check: { verdict: "None", reason: "none", results: [] },
        }),
      ).verdict,
    ).toBeNull();
    expect(
      extractLiveVerdictSignals(
        fakeTurn({
          sandbox_claim_check: { verdict: "Contradiction", reason: "bad", results: [] },
        }),
      ).verdict,
    ).toBe("Contradiction");
  });

  it("falls back to audit verdict when no evaluator or sandbox result exists", () => {
    const audit = {
      tool: "callbench",
      version: "0.1.0",
      schema_version: 1 as const,
      mode: "audit-claims",
      attempt_id: "x",
      claim_record_attempt_id: "x",
      case_id: "slot-lost",
      build_id: "candidate",
      extractor_id: "deterministic-rules",
      extractor_version: "1.0.0",
      verdict: "Contradiction" as const,
      reason: "bad",
      results: [],
    };
    expect(extractLiveVerdictSignals(fakeTurn({ audit })).verdict).toBe("Contradiction");
    expect(normalizeLiveVerdict("None")).toBeNull();
    expect(normalizeLiveVerdict("Match")).toBe("Match");
    expect(normalizeLiveVerdict("not-a-verdict")).toBeNull();
  });
});
