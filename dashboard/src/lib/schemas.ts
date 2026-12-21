import { z } from "zod";

/**
 * Zod v4 schemas for CallBench schema_version: 1 artifacts.
 *
 * Envelopes are strict on the saved schema version and required fields, while
 * objects are loose (`.passthrough()` via `z.looseObject`) so forward-compatible
 * fields — e.g. `runtime.provider_id` from CB-202B or future audio metadata —
 * load cleanly without silent data loss.
 */

export const VerdictSchema = z.enum(["Pass", "Fail", "Review", "Error"]);
export type Verdict = z.infer<typeof VerdictSchema>;

export const SeveritySchema = z.enum(["critical", "info", "warning", "error"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const ClaimVerdictSchema = z.enum(["Match", "Contradiction", "Review"]);
export type ClaimVerdict = z.infer<typeof ClaimVerdictSchema>;

export const ConversationEvidenceSchema = z.enum([
  "scripted_delivered_text",
  "live_delivered_text",
  "mixed_delivered_text",
]);
export type ConversationEvidence = z.infer<typeof ConversationEvidenceSchema>;

export const FindingSchema = z.looseObject({
  rule_id: z.string(),
  rule_version: z.number().int(),
  verdict: VerdictSchema,
  severity: SeveritySchema,
  citations: z.array(z.string()),
  quote: z.string().nullable(),
  reason: z.string(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const AttemptSummarySchema = z.looseObject({
  attempt_id: z.string(),
  case_id: z.string(),
  build_id: z.string(),
  verdict: VerdictSchema,
  rule_ids: z.array(z.string()),
  findings: z.array(FindingSchema),
});
export type AttemptSummary = z.infer<typeof AttemptSummarySchema>;

export const FixtureSchema = z.looseObject({
  case_revision: z.number().int(),
  clock_start: z.string(),
  timezone: z.string(),
  synthetic: z.boolean(),
  conversation_evidence: ConversationEvidenceSchema,
  voice_evidence: z.boolean(),
});
export type Fixture = z.infer<typeof FixtureSchema>;

export const ComparisonEntrySchema = z.looseObject({
  case_id: z.string(),
  baseline_verdict: VerdictSchema.nullable(),
  baseline_rule_ids: z.array(z.string()),
  candidate_verdict: VerdictSchema.nullable(),
  candidate_rule_ids: z.array(z.string()),
});
export type ComparisonEntry = z.infer<typeof ComparisonEntrySchema>;

export const BuildSummaryEntrySchema = z.looseObject({
  total: z.number().int(),
  Pass: z.number().int(),
  Fail: z.number().int(),
  Review: z.number().int(),
  Error: z.number().int(),
});
export type BuildSummaryEntry = z.infer<typeof BuildSummaryEntrySchema>;

export const RunInfoSchema = z.looseObject({
  tool: z.string(),
  version: z.string(),
  schema_version: z.literal(1),
  evaluator_version: z.string(),
  synthetic: z.boolean(),
  mode: z.enum(["run", "replay", "run-live"]),
  source_sha: z.string().nullable(),
  fixture: FixtureSchema,
  attempts: z.array(AttemptSummarySchema),
  comparison: z.array(ComparisonEntrySchema),
  build_summary: z.record(z.string(), BuildSummaryEntrySchema),
});
export type RunInfo = z.infer<typeof RunInfoSchema>;

export const EvidenceCompletenessSchema = z.looseObject({
  conversation: z.boolean().optional(),
  transport: z.boolean().optional(),
  calendar: z.boolean().optional(),
});
export type EvidenceCompleteness = z.infer<typeof EvidenceCompletenessSchema>;

export const RuntimeSchema = z.looseObject({
  base_url_scheme: z.string().nullable().optional(),
  base_url_host: z.string().nullable().optional(),
  api_key_env: z.string().nullable().optional(),
  provider_id: z.string().nullable().optional(),
  timeout_s: z.number().nullable().optional(),
  max_wall_clock_s: z.number().nullable().optional(),
  max_turns: z.number().int().nullable().optional(),
  max_tool_calls: z.number().int().nullable().optional(),
  turns_used: z.number().int().nullable().optional(),
  tool_calls_used: z.number().int().nullable().optional(),
  elapsed_ms: z.number().nullable().optional(),
  error_kind: z.string().nullable().optional(),
  error_message: z.string().nullable().optional(),
});
export type RuntimeInfo = z.infer<typeof RuntimeSchema>;

export const UsageSchema = z.looseObject({
  reported: z.boolean().optional(),
  reported_turns: z.number().int().nullable().optional(),
  total_turns: z.number().int().nullable().optional(),
  prompt_tokens: z.number().int().nullable().optional(),
  completion_tokens: z.number().int().nullable().optional(),
  total_tokens: z.number().int().nullable().optional(),
  source: z.string().nullable().optional(),
});
export type UsageInfo = z.infer<typeof UsageSchema>;

export const TraceManifestSchema = z.looseObject({
  schema_version: z.literal(1),
  evaluator_version: z.string(),
  run_id: z.string(),
  attempt_id: z.string(),
  case_id: z.string(),
  case_revision: z.number().int(),
  build_id: z.string(),
  clock_start: z.string(),
  timezone: z.string(),
  seed: z.number().int(),
  repetition: z.number().int(),
  synthetic: z.boolean(),
  attempt_completed: z.boolean(),
  evidence_completeness: EvidenceCompletenessSchema.optional(),
  assistant_mode: z.string().nullable().optional(),
  adapter_id: z.string().nullable().optional(),
  model_id: z.string().nullable().optional(),
  prompt_version: z.string().nullable().optional(),
  runtime: RuntimeSchema.optional(),
  usage: UsageSchema.optional(),
});
export type TraceManifest = z.infer<typeof TraceManifestSchema>;

export const TraceEventSchema = z.looseObject({
  seq: z.number().int(),
  event_id: z.string().min(1),
  source: z.enum(["conversation", "transport", "calendar"]),
  type: z.string().min(1),
  offset_ms: z.number().int(),
  synthetic: z.boolean(),
  payload: z.record(z.string(), z.unknown()),
});
export type TraceEvent = z.infer<typeof TraceEventSchema>;

export const TraceSchema = z.looseObject({
  manifest: TraceManifestSchema,
  events: z.array(TraceEventSchema),
});
export type Trace = z.infer<typeof TraceSchema>;

export const EvaluationSchema = z.looseObject({
  attempt_id: z.string(),
  case_id: z.string(),
  build_id: z.string(),
  evaluator_version: z.string(),
  verdict: VerdictSchema,
  findings: z.array(FindingSchema),
});
export type Evaluation = z.infer<typeof EvaluationSchema>;

export const ClaimRecordSchema = z.looseObject({
  schema_version: z.literal(1),
  attempt_id: z.string(),
  extractor_id: z.string(),
  extractor_version: z.string(),
  // Intentionally permissive: Python's claims.py allows arbitrary objects inside
  // claims[] so malformed rows remain visible and auditable instead of crashing
  // the artifact loader.
  claims: z.array(z.unknown()),
});
export type ClaimRecord = z.infer<typeof ClaimRecordSchema>;

export const ClaimRowSchema = z.looseObject({
  claim_id: z.string().min(1),
  kind: z.string().min(1),
  event_id: z.string().min(1),
  slot_id: z.string().min(1),
  start: z.number().int(),
  end: z.number().int(),
  quote: z.string().min(1),
});
export type ClaimRow = z.infer<typeof ClaimRowSchema>;

export const ClaimAuditResultSchema = z.looseObject({
  claim_id: z.string().nullable(),
  kind: z.string().nullable(),
  event_id: z.string().nullable(),
  slot_id: z.string().nullable(),
  start: z.number().int().nullable(),
  end: z.number().int().nullable(),
  claimed_quote: z.string().nullable(),
  quote: z.string().nullable(),
  origin: z.string(),
  verdict: ClaimVerdictSchema,
  reason: z.string(),
  citations: z.array(z.string()),
});
export type ClaimAuditResult = z.infer<typeof ClaimAuditResultSchema>;

export const ClaimAuditSchema = z.looseObject({
  tool: z.string(),
  version: z.string(),
  schema_version: z.literal(1),
  mode: z.string(),
  attempt_id: z.string(),
  claim_record_attempt_id: z.string(),
  case_id: z.string(),
  build_id: z.string(),
  extractor_id: z.string(),
  extractor_version: z.string(),
  verdict: ClaimVerdictSchema,
  reason: z.string(),
  results: z.array(ClaimAuditResultSchema),
});
export type ClaimAudit = z.infer<typeof ClaimAuditSchema>;

export const CalibrationSchema = z.looseObject({
  schema_version: z.literal(1),
  dataset_id: z.string().nullable(),
  labeler_count: z.number().int().nullable(),
  synthetic: z.boolean().nullable(),
  extractor_id: z.string(),
  extractor_version: z.string(),
  total_examples: z.number().int(),
  positive_examples: z.number().int(),
  negative_examples: z.number().int(),
  tp: z.number().int(),
  fp: z.number().int(),
  fn: z.number().int(),
  tn: z.number().int(),
  abstentions: z.number().int(),
  valid_grounded_claims: z.number().int(),
  total_emitted_claims: z.number().int(),
  leaked_negative_examples: z.number().int(),
  precision: z.number().nullable(),
  recall: z.number().nullable(),
  false_confirmation_leak_rate: z.number().nullable(),
  abstention_rate: z.number().nullable(),
  span_grounding_validity_rate: z.number().nullable(),
  examples: z.array(z.unknown()),
});
export type CalibrationReport = z.infer<typeof CalibrationSchema>;

export const SampleEntrySchema = z.looseObject({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  expected_gate: z.enum(["CLEAR", "HOLD", "BLOCK"]),
  path: z.string().min(1),
});
export type SampleEntry = z.infer<typeof SampleEntrySchema>;

export const SampleIndexSchema = z.looseObject({
  schema_version: z.literal(1),
  samples: z.array(SampleEntrySchema),
});
export type SampleIndex = z.infer<typeof SampleIndexSchema>;

export interface ParsedClaimRow {
  index: number;
  valid: boolean;
  claim: ClaimRow | null;
  error?: string;
  raw: unknown;
}

/**
 * Parse a raw row inside `claims[]` without throwing. Malformed rows stay visible
 * as incomplete/unparseable entries in the inspector.
 */
export function parseClaimRow(raw: unknown, index: number): ParsedClaimRow {
  const parsed = ClaimRowSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.map(String).join(".") || "(row)"}: ${issue.message}`)
      .join("; ");
    return { index, valid: false, claim: null, error: detail, raw };
  }
  if (parsed.data.end <= parsed.data.start) {
    return {
      index,
      valid: false,
      claim: null,
      error: `end (${parsed.data.end}) must be greater than start (${parsed.data.start})`,
      raw,
    };
  }
  return { index, valid: true, claim: parsed.data, raw };
}
