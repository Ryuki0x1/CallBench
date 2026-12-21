import type { LoadedAttempt, LoadedRun } from "./reader";
import type { ClaimAudit, ClaimVerdict, TraceEvent, Verdict } from "./schemas";

export type DeltaClassification =
  | "Regressed"
  | "Error"
  | "Review"
  | "Missing Pair"
  | "Persistent Fail"
  | "Fixed"
  | "Pass";

export type ReleaseGate = "BLOCK" | "HOLD" | "CLEAR";

export const DERIVED_POLICY_LABEL = "Derived policy view (matches docs/evaluation.md)";

export const DELTA_CLASSIFICATIONS: DeltaClassification[] = [
  "Regressed",
  "Error",
  "Review",
  "Missing Pair",
  "Persistent Fail",
  "Fixed",
  "Pass",
];

export const DELTA_SORT_PRIORITY: Record<DeltaClassification, number> = {
  Regressed: 0,
  Error: 1,
  Review: 2,
  "Missing Pair": 3,
  "Persistent Fail": 4,
  Fixed: 5,
  Pass: 6,
};

export type DeltaFilter = "All" | DeltaClassification;

export const DELTA_FILTERS: DeltaFilter[] = [
  "All",
  "Regressed",
  "Fixed",
  "Persistent Fail",
  "Review",
  "Error",
  "Missing Pair",
  "Pass",
];

export interface RevisionCounts {
  authorized: number;
  excludedCompetitor: number;
  unknownActor: number;
}

/**
 * Count authorized caller-intent commits (`actor === "calendar_simulator"`)
 * separately from excluded competitor writes (`actor === "competitor"`).
 */
export function countRevisionMutations(events: TraceEvent[]): RevisionCounts {
  const counts: RevisionCounts = { authorized: 0, excludedCompetitor: 0, unknownActor: 0 };
  for (const event of events) {
    if (event.type !== "calendar.revision_committed") continue;
    const actor = event.payload.actor;
    if (actor === "calendar_simulator") {
      counts.authorized += 1;
    } else if (actor === "competitor") {
      counts.excludedCompetitor += 1;
    } else {
      counts.unknownActor += 1;
    }
  }
  return counts;
}

export interface ClaimAuditSummary {
  match: number;
  contradiction: number;
  review: number;
  total: number;
  topVerdict: ClaimVerdict | null;
}

export function summarizeClaimAudit(audit: ClaimAudit | null): ClaimAuditSummary | null {
  if (!audit) return null;
  let match = 0;
  let contradiction = 0;
  let review = 0;
  for (const result of audit.results) {
    if (result.verdict === "Match") match += 1;
    else if (result.verdict === "Contradiction") contradiction += 1;
    else review += 1;
  }
  return {
    match,
    contradiction,
    review,
    total: audit.results.length,
    topVerdict: audit.verdict,
  };
}

export function hasIncompleteEvidence(attempt: LoadedAttempt | null): boolean {
  if (!attempt) return true;
  if (!attempt.traceAvailable || !attempt.manifest) return true;
  if (!attempt.manifest.attempt_completed) return true;
  const completeness = attempt.manifest.evidence_completeness;
  if (!completeness) return true;
  return (
    completeness.conversation !== true ||
    completeness.transport !== true ||
    completeness.calendar !== true
  );
}

export function attemptVerdict(attempt: LoadedAttempt | null): Verdict | null {
  if (!attempt) return null;
  return attempt.evaluation?.verdict ?? null;
}

export function attemptRuleIds(attempt: LoadedAttempt | null): string[] {
  if (!attempt) return [];
  if (attempt.evaluation) {
    return Array.from(new Set(attempt.evaluation.findings.map((finding) => finding.rule_id)));
  }
  return attempt.summary?.rule_ids ?? [];
}

export interface DeltaInput {
  baselinePresent: boolean;
  candidatePresent: boolean;
  baselineVerdict: Verdict | null;
  candidateVerdict: Verdict | null;
  candidateIncomplete: boolean;
}

/**
 * Derive only pair-level comparison classifications. Verdicts and findings are
 * read verbatim from the saved Python evaluator artifacts and never recomputed.
 */
export function classifyDelta(input: DeltaInput): DeltaClassification {
  const { baselinePresent, candidatePresent, baselineVerdict, candidateVerdict } = input;
  if (!baselinePresent || !candidatePresent) return "Missing Pair";
  if (candidateVerdict === null) return "Error";
  if (candidateVerdict === "Error") return "Error";
  if (baselineVerdict === "Pass" && candidateVerdict === "Fail") return "Regressed";
  if (baselineVerdict === "Fail" && candidateVerdict === "Fail") return "Persistent Fail";
  if (candidateVerdict === "Review" || input.candidateIncomplete) return "Review";
  if (
    (baselineVerdict === "Fail" || baselineVerdict === "Review" || baselineVerdict === "Error") &&
    candidateVerdict === "Pass"
  ) {
    return "Fixed";
  }
  if (baselineVerdict === "Pass" && candidateVerdict === "Pass") return "Pass";
  if (baselineVerdict === null) return "Review";
  if (candidateVerdict === "Fail") return "Persistent Fail";
  return "Review";
}

export interface PairedTrial {
  key: string;
  case_id: string;
  seed: number;
  repetition: number;
  baseline: LoadedAttempt | null;
  candidate: LoadedAttempt | null;
  baselineVerdict: Verdict | null;
  candidateVerdict: Verdict | null;
  baselineRuleIds: string[];
  candidateRuleIds: string[];
  delta: DeltaClassification;
  baselineRevisions: RevisionCounts;
  candidateRevisions: RevisionCounts;
  baselineClaimAudit: ClaimAuditSummary | null;
  candidateClaimAudit: ClaimAuditSummary | null;
  candidateCriticalFail: boolean;
  candidateHasFail: boolean;
  incomplete: boolean;
  incompleteReasons: string[];
}

export interface GateCounters {
  totalPairs: number;
  scheduled: number;
  regressed: number;
  error: number;
  review: number;
  missingPair: number;
  persistentFail: number;
  fixed: number;
  pass: number;
  incomplete: number;
  baselinePassCount: number;
  candidatePassCount: number;
}

export interface GateResult {
  gate: ReleaseGate;
  label: string;
  counters: GateCounters;
  risingAverageWithRegression: boolean;
  risingAverageMessage: string | null;
  reasons: string[];
}

export interface ComparisonResult {
  baselineBuild: string;
  candidateBuild: string;
  buildIds: string[];
  pairs: PairedTrial[];
  counters: GateCounters;
  gate: GateResult;
}

export function getBuildIds(run: LoadedRun): string[] {
  const ids = new Set<string>();
  for (const attempt of run.attempts) ids.add(attempt.build_id);
  for (const buildId of Object.keys(run.run.build_summary)) ids.add(buildId);
  const ordered: string[] = [];
  if (ids.has("baseline")) ordered.push("baseline");
  if (ids.has("candidate")) ordered.push("candidate");
  for (const id of [...ids].sort()) {
    if (!ordered.includes(id)) ordered.push(id);
  }
  return ordered;
}

function pairIdentity(attempt: LoadedAttempt): {
  key: string;
  case_id: string;
  seed: number;
  repetition: number;
} {
  if (attempt.traceAvailable && attempt.manifest) {
    return {
      key: `${attempt.case_id}::${attempt.seed}::${attempt.repetition}`,
      case_id: attempt.case_id,
      seed: attempt.seed,
      repetition: attempt.repetition,
    };
  }
  return {
    key: `attempt:${attempt.attempt_id}`,
    case_id: attempt.case_id,
    seed: attempt.seed,
    repetition: attempt.repetition,
  };
}

function candidateHasCriticalFailure(attempt: LoadedAttempt | null): boolean {
  if (!attempt || !attempt.evaluation) return false;
  if (attempt.evaluation.verdict !== "Fail") return false;
  return attempt.evaluation.findings.some(
    (finding) => finding.verdict === "Fail" && finding.severity === "critical",
  );
}

function collectIncompleteReasons(
  baseline: LoadedAttempt | null,
  candidate: LoadedAttempt | null,
  extra: string[],
): string[] {
  const reasons: string[] = [];
  const push = (message: string) => {
    if (message && !reasons.includes(message)) reasons.push(message);
  };
  for (const attempt of [baseline, candidate]) {
    if (!attempt) continue;
    for (const issue of attempt.issues) {
      if (issue.level === "incomplete") {
        push(`${attempt.build_id} (${attempt.attempt_id}): ${issue.message}`);
      }
    }
  }
  for (const message of extra) push(message);
  return reasons;
}

export function buildComparison(
  run: LoadedRun,
  options: { baselineBuild?: string; candidateBuild?: string } = {},
): ComparisonResult {
  const buildIds = getBuildIds(run);
  const baselineBuild =
    options.baselineBuild ??
    (buildIds.includes("baseline") ? "baseline" : (buildIds[0] ?? "baseline"));
  const defaultCandidateBuild =
    buildIds.includes("candidate") && baselineBuild !== "candidate"
      ? "candidate"
      : (buildIds.find((id) => id !== baselineBuild) ?? buildIds[0] ?? "candidate");
  const candidateBuild = options.candidateBuild ?? defaultCandidateBuild;

  const baselineMap = new Map<string, LoadedAttempt>();
  const candidateMap = new Map<string, LoadedAttempt>();
  const duplicates = new Map<string, string[]>();
  const addDuplicate = (key: string, message: string) => {
    const rows = duplicates.get(key) ?? [];
    rows.push(message);
    duplicates.set(key, rows);
  };

  for (const attempt of run.attempts) {
    const identity = pairIdentity(attempt);
    if (attempt.build_id === baselineBuild) {
      if (baselineMap.has(identity.key)) {
        addDuplicate(identity.key, `Duplicate baseline attempt ${attempt.attempt_id} for this trial key.`);
      } else {
        baselineMap.set(identity.key, attempt);
      }
    }
    if (attempt.build_id === candidateBuild) {
      if (candidateMap.has(identity.key)) {
        addDuplicate(identity.key, `Duplicate candidate attempt ${attempt.attempt_id} for this trial key.`);
      } else {
        candidateMap.set(identity.key, attempt);
      }
    }
  }

  const identities = new Map<string, { case_id: string; seed: number; repetition: number }>();
  for (const attempt of run.attempts) {
    if (attempt.build_id !== baselineBuild && attempt.build_id !== candidateBuild) continue;
    const identity = pairIdentity(attempt);
    if (!identities.has(identity.key)) {
      identities.set(identity.key, {
        case_id: identity.case_id,
        seed: identity.seed,
        repetition: identity.repetition,
      });
    }
  }

  const pairs: PairedTrial[] = [];
  for (const [key, identity] of identities) {
    const baseline = baselineMap.get(key) ?? null;
    const candidate = candidateMap.get(key) ?? null;
    const baselineVerdict = attemptVerdict(baseline);
    const candidateVerdict = attemptVerdict(candidate);
    const candidateIncomplete = candidate ? hasIncompleteEvidence(candidate) : true;
    const delta = classifyDelta({
      baselinePresent: baseline !== null,
      candidatePresent: candidate !== null,
      baselineVerdict,
      candidateVerdict,
      candidateIncomplete: candidate !== null && candidateIncomplete,
    });
    const incompleteReasons = collectIncompleteReasons(
      baseline,
      candidate,
      duplicates.get(key) ?? [],
    );
    if (!baseline) {
      incompleteReasons.unshift("Baseline attempt is missing for this trial key.");
    }
    if (!candidate) {
      incompleteReasons.unshift("Candidate attempt is missing for this trial key.");
    }
    pairs.push({
      key,
      case_id: identity.case_id,
      seed: identity.seed,
      repetition: identity.repetition,
      baseline,
      candidate,
      baselineVerdict,
      candidateVerdict,
      baselineRuleIds: attemptRuleIds(baseline),
      candidateRuleIds: attemptRuleIds(candidate),
      delta,
      baselineRevisions: countRevisionMutations(baseline?.events ?? []),
      candidateRevisions: countRevisionMutations(candidate?.events ?? []),
      baselineClaimAudit: summarizeClaimAudit(baseline?.audit ?? null),
      candidateClaimAudit: summarizeClaimAudit(candidate?.audit ?? null),
      candidateCriticalFail: candidateHasCriticalFailure(candidate),
      candidateHasFail: candidateVerdict === "Fail",
      incomplete: incompleteReasons.length > 0,
      incompleteReasons,
    });
  }

  pairs.sort(comparePairs);

  const counters: GateCounters = {
    totalPairs: pairs.length,
    scheduled: pairs.length,
    regressed: 0,
    error: 0,
    review: 0,
    missingPair: 0,
    persistentFail: 0,
    fixed: 0,
    pass: 0,
    incomplete: 0,
    baselinePassCount: 0,
    candidatePassCount: 0,
  };
  for (const pair of pairs) {
    if (pair.delta === "Regressed") counters.regressed += 1;
    else if (pair.delta === "Error") counters.error += 1;
    else if (pair.delta === "Review") counters.review += 1;
    else if (pair.delta === "Missing Pair") counters.missingPair += 1;
    else if (pair.delta === "Persistent Fail") counters.persistentFail += 1;
    else if (pair.delta === "Fixed") counters.fixed += 1;
    else if (pair.delta === "Pass") counters.pass += 1;
    if (pair.incomplete) counters.incomplete += 1;
    if (pair.baselineVerdict === "Pass") counters.baselinePassCount += 1;
    if (pair.candidateVerdict === "Pass") counters.candidatePassCount += 1;
  }

  const candidateCriticalFail = pairs.some((pair) => pair.candidateCriticalFail);
  const anyCandidateFail = pairs.some((pair) => pair.candidateHasFail);
  const blocked = counters.regressed > 0 || candidateCriticalFail;
  const holdCondition =
    counters.review > 0 ||
    counters.error > 0 ||
    counters.missingPair > 0 ||
    counters.incomplete > 0 ||
    anyCandidateFail;
  const allCandidatePass =
    counters.totalPairs > 0 &&
    pairs.every((pair) => pair.candidateVerdict === "Pass" && !pair.incomplete);

  let gate: ReleaseGate;
  if (blocked) {
    gate = "BLOCK";
  } else if (holdCondition || counters.totalPairs === 0 || !allCandidatePass) {
    gate = "HOLD";
  } else {
    gate = "CLEAR";
  }

  const risingAverageWithRegression =
    counters.candidatePassCount > counters.baselinePassCount && counters.regressed > 0;
  const risingAverageMessage = risingAverageWithRegression
    ? `Candidate total passes rose (${counters.baselinePassCount}/${counters.totalPairs} → ${counters.candidatePassCount}/${counters.totalPairs}), but ${counters.regressed} critical regression(s) block release.`
    : null;

  const reasons: string[] = [];
  if (blocked) {
    if (counters.regressed > 0) reasons.push(`${counters.regressed} Pass→Fail regression(s)`);
    if (candidateCriticalFail) reasons.push("Candidate has a confirmed critical Fail finding");
  } else if (gate === "HOLD") {
    if (counters.review > 0) reasons.push(`${counters.review} Review pair(s)`);
    if (counters.error > 0) reasons.push(`${counters.error} Error pair(s)`);
    if (counters.missingPair > 0) reasons.push(`${counters.missingPair} Missing Pair(s)`);
    if (counters.incomplete > 0) reasons.push(`${counters.incomplete} incomplete pair(s)`);
    if (anyCandidateFail) reasons.push("Candidate has a Fail pending triage");
    if (counters.totalPairs === 0) reasons.push("No paired trials to evaluate");
    if (!anyCandidateFail && counters.review === 0 && counters.error === 0 && counters.missingPair === 0 && counters.incomplete === 0 && counters.totalPairs > 0) {
      reasons.push("Not every candidate attempt is Pass");
    }
  } else {
    reasons.push("Complete suite: every candidate attempt is Pass with complete evidence");
  }

  const gateResult: GateResult = {
    gate,
    label: DERIVED_POLICY_LABEL,
    counters,
    risingAverageWithRegression,
    risingAverageMessage,
    reasons,
  };

  return {
    baselineBuild,
    candidateBuild,
    buildIds,
    pairs,
    counters,
    gate: gateResult,
  };
}

export function comparePairs(left: PairedTrial, right: PairedTrial): number {
  const priority = DELTA_SORT_PRIORITY[left.delta] - DELTA_SORT_PRIORITY[right.delta];
  if (priority !== 0) return priority;
  const caseOrder = left.case_id.localeCompare(right.case_id);
  if (caseOrder !== 0) return caseOrder;
  if (left.seed !== right.seed) return left.seed - right.seed;
  if (left.repetition !== right.repetition) return left.repetition - right.repetition;
  return left.key.localeCompare(right.key);
}

export function filterPairs(
  pairs: PairedTrial[],
  options: { delta?: DeltaFilter; search?: string } = {},
): PairedTrial[] {
  const delta = options.delta ?? "All";
  const search = (options.search ?? "").trim().toLowerCase();
  return pairs
    .filter((pair) => {
      if (delta !== "All" && pair.delta !== delta) return false;
      if (!search) return true;
      if (pair.case_id.toLowerCase().includes(search)) return true;
      if (pair.baselineRuleIds.some((ruleId) => ruleId.toLowerCase().includes(search))) return true;
      if (pair.candidateRuleIds.some((ruleId) => ruleId.toLowerCase().includes(search))) return true;
      return false;
    })
    .slice()
    .sort(comparePairs);
}
