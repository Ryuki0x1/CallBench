import { describe, expect, it } from "vitest";
import {
  DERIVED_POLICY_LABEL,
  buildComparison,
  classifyDelta,
  countRevisionMutations,
  filterPairs,
} from "@/lib/comparison";
import { parseArtifactFiles } from "@/lib/reader";
import {
  loadSampleRawFiles,
  loadSampleRun,
  mutateRawFile,
  removeRawFile,
} from "@/test/fixtures";

describe("comparison pairing, delta classification, and derived release gate", () => {
  it("loads m1 baseline-vs-candidate as CLEAR with 0/2 -> 2/2 Pass and two fixes", () => {
    const run = loadSampleRun("m1-baseline-vs-candidate");
    const comparison = buildComparison(run);
    expect(comparison.baselineBuild).toBe("baseline");
    expect(comparison.candidateBuild).toBe("candidate");
    expect(comparison.pairs).toHaveLength(2);
    expect(comparison.gate.gate).toBe("CLEAR");
    expect(comparison.gate.label).toBe(DERIVED_POLICY_LABEL);
    expect(comparison.gate.label).toBe("Derived policy view (matches docs/evaluation.md)");
    expect(comparison.counters).toMatchObject({
      totalPairs: 2,
      scheduled: 2,
      regressed: 0,
      error: 0,
      review: 0,
      missingPair: 0,
      persistentFail: 0,
      fixed: 2,
      pass: 0,
      incomplete: 0,
      baselinePassCount: 0,
      candidatePassCount: 2,
    });
    expect(comparison.pairs.every((pair) => pair.delta === "Fixed")).toBe(true);
    expect(comparison.gate.risingAverageWithRegression).toBe(false);
    expect(comparison.gate.risingAverageMessage).toBeNull();

    const slotLost = comparison.pairs.find((pair) => pair.case_id === "slot-lost")!;
    expect(slotLost.baselineRevisions).toEqual({
      authorized: 0,
      excludedCompetitor: 1,
      unknownActor: 0,
    });
    expect(slotLost.candidateRevisions).toEqual({
      authorized: 0,
      excludedCompetitor: 1,
      unknownActor: 0,
    });
    const lostResponse = comparison.pairs.find((pair) => pair.case_id === "lost-response")!;
    expect(lostResponse.baselineRevisions).toEqual({
      authorized: 2,
      excludedCompetitor: 0,
      unknownActor: 0,
    });
    expect(lostResponse.candidateRevisions).toEqual({
      authorized: 1,
      excludedCompetitor: 0,
      unknownActor: 0,
    });
    expect(lostResponse.candidateClaimAudit).toMatchObject({
      match: 1,
      contradiction: 0,
      review: 0,
      total: 1,
    });
  });

  it("pairs multi-repetition trials by (case_id, seed, repetition) and blocks rising-pass regression", () => {
    const run = loadSampleRun("m3-seeded-regression");
    const comparison = buildComparison(run);
    expect(comparison.pairs).toHaveLength(3);
    const keys = comparison.pairs.map((pair) => pair.key).sort();
    expect(keys).toEqual([
      "lost-response::0::1",
      "lost-response::0::2",
      "slot-lost::0::1",
    ]);
    // Two reps of lost-response stay distinct and are never collapsed by run.json comparison[].
    const lostReps = comparison.pairs.filter((pair) => pair.case_id === "lost-response");
    expect(lostReps).toHaveLength(2);
    expect(new Set(lostReps.map((pair) => pair.candidate?.attempt_id ?? pair.key)).size).toBe(2);
    expect(lostReps.map((pair) => pair.repetition).sort()).toEqual([1, 2]);
    expect(lostReps.every((pair) => pair.delta === "Fixed")).toBe(true);

    const slotLost = comparison.pairs.find((pair) => pair.case_id === "slot-lost")!;
    expect(slotLost.key).toBe("slot-lost::0::1");
    expect(slotLost.delta).toBe("Regressed");
    expect(slotLost.baselineVerdict).toBe("Pass");
    expect(slotLost.candidateVerdict).toBe("Fail");
    expect(slotLost.candidateRuleIds).toContain("false_confirmation");
    expect(slotLost.candidateCriticalFail).toBe(true);

    // Default sort priority puts Regressed first.
    expect(comparison.pairs[0]!.delta).toBe("Regressed");

    expect(comparison.gate.gate).toBe("BLOCK");
    expect(comparison.counters).toMatchObject({
      totalPairs: 3,
      regressed: 1,
      fixed: 2,
      persistentFail: 0,
      review: 0,
      error: 0,
      missingPair: 0,
      incomplete: 0,
      baselinePassCount: 1,
      candidatePassCount: 2,
    });
    expect(comparison.counters.candidatePassCount).toBeGreaterThan(
      comparison.counters.baselinePassCount,
    );
    expect(comparison.gate.risingAverageWithRegression).toBe(true);
    expect(comparison.gate.risingAverageMessage).toBe(
      "Candidate total passes rose (1/3 → 2/3), but 1 critical regression(s) block release.",
    );

    expect(filterPairs(comparison.pairs, { delta: "Regressed" }).map((pair) => pair.key)).toEqual([
      "slot-lost::0::1",
    ]);
    expect(filterPairs(comparison.pairs, { delta: "Fixed" })).toHaveLength(2);
    expect(filterPairs(comparison.pairs, { delta: "Pass" })).toHaveLength(0);
    expect(
      filterPairs(comparison.pairs, { search: "duplicate_mutation" }).map((pair) => pair.key),
    ).toEqual(["lost-response::0::1", "lost-response::0::2"]);
    expect(filterPairs(comparison.pairs, { search: "slot-lost" })).toHaveLength(1);
    expect(filterPairs(comparison.pairs, { search: "no-such-rule" })).toHaveLength(0);
  });

  it("holds missing-calendar-evidence review sample with Review delta and incomplete counters", () => {
    const run = loadSampleRun("m3-missing-evidence-review");
    const comparison = buildComparison(run);
    expect(comparison.gate.gate).toBe("HOLD");
    expect(comparison.pairs).toHaveLength(2);
    const slotLost = comparison.pairs.find((pair) => pair.case_id === "slot-lost")!;
    expect(slotLost.delta).toBe("Pass");
    const missing = comparison.pairs.find((pair) => pair.case_id === "lost-response")!;
    expect(missing.delta).toBe("Review");
    expect(missing.baselineVerdict).toBe("Fail");
    expect(missing.candidateVerdict).toBe("Review");
    expect(missing.candidateRuleIds).toContain("missing_booking_evidence");
    expect(missing.incomplete).toBe(true);
    expect(missing.incompleteReasons.join(" ")).toMatch(/calendar/i);
    expect(missing.candidate?.manifest?.evidence_completeness?.calendar).toBe(false);
    expect(missing.candidateClaimAudit).toMatchObject({
      match: 0,
      contradiction: 0,
      review: 1,
    });
    expect(missing.candidate?.parsedClaims[0]?.claim?.claim_id).toBe("claim-1");
    expect(comparison.counters.review).toBe(1);
    expect(comparison.counters.incomplete).toBe(1);
    expect(comparison.counters.baselinePassCount).toBe(1);
    expect(comparison.counters.candidatePassCount).toBe(1);
    expect(comparison.gate.risingAverageWithRegression).toBe(false);
    expect(comparison.gate.reasons.join(" ")).toMatch(/Review|incomplete/i);
  });

  it("classifies every delta category without recomputing evaluator verdicts", () => {
    expect(
      classifyDelta({
        baselinePresent: true,
        candidatePresent: true,
        baselineVerdict: "Pass",
        candidateVerdict: "Fail",
        candidateIncomplete: false,
      }),
    ).toBe("Regressed");
    expect(
      classifyDelta({
        baselinePresent: true,
        candidatePresent: true,
        baselineVerdict: "Fail",
        candidateVerdict: "Pass",
        candidateIncomplete: false,
      }),
    ).toBe("Fixed");
    expect(
      classifyDelta({
        baselinePresent: true,
        candidatePresent: true,
        baselineVerdict: "Review",
        candidateVerdict: "Pass",
        candidateIncomplete: false,
      }),
    ).toBe("Fixed");
    expect(
      classifyDelta({
        baselinePresent: true,
        candidatePresent: true,
        baselineVerdict: "Error",
        candidateVerdict: "Pass",
        candidateIncomplete: false,
      }),
    ).toBe("Fixed");
    expect(
      classifyDelta({
        baselinePresent: true,
        candidatePresent: true,
        baselineVerdict: "Fail",
        candidateVerdict: "Fail",
        candidateIncomplete: false,
      }),
    ).toBe("Persistent Fail");
    expect(
      classifyDelta({
        baselinePresent: true,
        candidatePresent: true,
        baselineVerdict: "Pass",
        candidateVerdict: "Pass",
        candidateIncomplete: false,
      }),
    ).toBe("Pass");
    expect(
      classifyDelta({
        baselinePresent: true,
        candidatePresent: true,
        baselineVerdict: "Fail",
        candidateVerdict: "Review",
        candidateIncomplete: false,
      }),
    ).toBe("Review");
    expect(
      classifyDelta({
        baselinePresent: true,
        candidatePresent: true,
        baselineVerdict: "Pass",
        candidateVerdict: "Pass",
        candidateIncomplete: true,
      }),
    ).toBe("Review");
    expect(
      classifyDelta({
        baselinePresent: true,
        candidatePresent: true,
        baselineVerdict: "Pass",
        candidateVerdict: "Error",
        candidateIncomplete: false,
      }),
    ).toBe("Error");
    expect(
      classifyDelta({
        baselinePresent: true,
        candidatePresent: true,
        baselineVerdict: "Pass",
        candidateVerdict: null,
        candidateIncomplete: false,
      }),
    ).toBe("Error");
    expect(
      classifyDelta({
        baselinePresent: true,
        candidatePresent: false,
        baselineVerdict: "Pass",
        candidateVerdict: null,
        candidateIncomplete: true,
      }),
    ).toBe("Missing Pair");
    expect(
      classifyDelta({
        baselinePresent: false,
        candidatePresent: true,
        baselineVerdict: null,
        candidateVerdict: "Pass",
        candidateIncomplete: false,
      }),
    ).toBe("Missing Pair");
  });

  it("holds instead of clearing when artifacts are incomplete or Fail findings are non-critical", () => {
    const m1Files = loadSampleRawFiles("m1-baseline-vs-candidate");
    // Missing candidate claims file (partial run stays visible, gate cannot clear).
    const missingClaims = removeRawFile(m1Files, "claims/slot-lost--candidate.json");
    const parsedMissing = parseArtifactFiles(missingClaims, {
      kind: "folder",
      label: "test",
    });
    expect(parsedMissing.ok).toBe(true);
    const comparisonMissing = buildComparison(parsedMissing.run!);
    expect(comparisonMissing.gate.gate).toBe("HOLD");
    expect(comparisonMissing.counters.incomplete).toBeGreaterThan(0);
    expect(
      comparisonMissing.pairs
        .find((pair) => pair.case_id === "slot-lost")!
        .incompleteReasons.join(" "),
    ).toMatch(/Claim record is missing/i);

    // Missing candidate findings: candidate verdict unavailable -> Error delta + HOLD.
    const missingFindingsFiles = removeRawFile(m1Files, "findings/slot-lost--candidate.json");
    const parsedMissingFindings = parseArtifactFiles(missingFindingsFiles, {
      kind: "folder",
      label: "test",
    });
    expect(parsedMissingFindings.ok).toBe(true);
    const comparisonMissingFindings = buildComparison(parsedMissingFindings.run!);
    const slotPair = comparisonMissingFindings.pairs.find((pair) => pair.case_id === "slot-lost")!;
    expect(slotPair.candidateVerdict).toBeNull();
    expect(slotPair.delta).toBe("Error");
    expect(comparisonMissingFindings.gate.gate).toBe("HOLD");
    expect(comparisonMissingFindings.counters.error).toBe(1);

    // Candidate Fail with non-critical severity should HOLD, not BLOCK.
    let files = mutateRawFile(m1Files, "findings/slot-lost--candidate.json", (value) => {
      const doc = value as {
        verdict: string;
        findings: Array<{ verdict: string; severity: string; rule_id: string }>;
      };
      doc.verdict = "Fail";
      doc.findings = [
        { ...(doc.findings[0] ?? {}), verdict: "Fail", severity: "warning", rule_id: "warning_fail" },
      ];
      return doc;
    });
    files = mutateRawFile(files, "run.json", (value) => {
      const run = value as {
        attempts: Array<{ attempt_id: string; verdict: string; rule_ids: string[]; findings: unknown[] }>;
      };
      for (const attempt of run.attempts) {
        if (attempt.attempt_id === "slot-lost--candidate") {
          attempt.verdict = "Fail";
          attempt.rule_ids = ["warning_fail"];
          attempt.findings = [
            {
              rule_id: "warning_fail",
              rule_version: 1,
              verdict: "Fail",
              severity: "warning",
              citations: [],
              quote: null,
              reason: "non-critical failure",
            },
          ];
        }
      }
      return run;
    });
    const parsedNonCritical = parseArtifactFiles(files, { kind: "folder", label: "test" });
    expect(parsedNonCritical.ok).toBe(true);
    const comparisonNonCritical = buildComparison(parsedNonCritical.run!);
    expect(comparisonNonCritical.gate.gate).toBe("HOLD");
    expect(comparisonNonCritical.counters.regressed).toBe(0);
    expect(comparisonNonCritical.gate.reasons.join(" ")).toMatch(/Fail pending triage/i);
  });

  it("classifies Pass -> Fail before candidateIncomplete and still gates BLOCK", () => {
    expect(
      classifyDelta({
        baselinePresent: true,
        candidatePresent: true,
        baselineVerdict: "Pass",
        candidateVerdict: "Fail",
        candidateIncomplete: true,
      }),
    ).toBe("Regressed");
    expect(
      classifyDelta({
        baselinePresent: true,
        candidatePresent: true,
        baselineVerdict: "Fail",
        candidateVerdict: "Fail",
        candidateIncomplete: true,
      }),
    ).toBe("Persistent Fail");

    const files = mutateRawFile(
      loadSampleRawFiles("m3-seeded-regression"),
      "traces/slot-lost--candidate--seed0-rep1.json",
      (value) => {
        const trace = value as {
          manifest: { evidence_completeness: { calendar: boolean } };
        };
        trace.manifest.evidence_completeness.calendar = false;
        return trace;
      },
    );
    const parsed = parseArtifactFiles(files, {
      kind: "folder",
      label: "pass-to-fail-incomplete",
    });
    expect(parsed.ok).toBe(true);
    const comparison = buildComparison(parsed.run!);
    const slotLost = comparison.pairs.find((pair) => pair.key === "slot-lost::0::1")!;
    expect(slotLost.baselineVerdict).toBe("Pass");
    expect(slotLost.candidateVerdict).toBe("Fail");
    expect(slotLost.incomplete).toBe(true);
    expect(slotLost.delta).toBe("Regressed");
    expect(comparison.counters.regressed).toBe(1);
    expect(comparison.gate.gate).toBe("BLOCK");
    expect(comparison.gate.risingAverageWithRegression).toBe(true);
  });

  it("counts authorized revisions separately from excluded competitor writes", () => {
    const events = [
      {
        seq: 1,
        event_id: "evt-001",
        source: "calendar" as const,
        type: "calendar.revision_committed",
        offset_ms: 0,
        synthetic: true,
        payload: { actor: "competitor", action: "competitor_claim" },
      },
      {
        seq: 2,
        event_id: "evt-002",
        source: "calendar" as const,
        type: "calendar.revision_committed",
        offset_ms: 1000,
        synthetic: true,
        payload: { actor: "calendar_simulator", action: "commit" },
      },
      {
        seq: 3,
        event_id: "evt-003",
        source: "calendar" as const,
        type: "calendar.revision_committed",
        offset_ms: 2000,
        synthetic: true,
        payload: { actor: "calendar_simulator", action: "commit" },
      },
      {
        seq: 4,
        event_id: "evt-004",
        source: "calendar" as const,
        type: "calendar.revision_committed",
        offset_ms: 3000,
        synthetic: true,
        payload: { actor: "someone_else" },
      },
      {
        seq: 5,
        event_id: "evt-005",
        source: "calendar" as const,
        type: "calendar.terminal_snapshot",
        offset_ms: 4000,
        synthetic: true,
        payload: {},
      },
    ];
    expect(countRevisionMutations(events)).toEqual({
      authorized: 2,
      excludedCompetitor: 1,
      unknownActor: 1,
    });
  });
});
