import { describe, expect, it } from "vitest";
import {
  CalibrationSchema,
  ClaimAuditSchema,
  ClaimRecordSchema,
  EvaluationSchema,
  RunInfoSchema,
  SampleIndexSchema,
  TraceSchema,
  parseClaimRow,
} from "@/lib/schemas";
import { loadSampleRawFiles, readPublicFile } from "@/test/fixtures";

function readSampleJson<T = unknown>(sampleId: string, relative: string): T {
  const file = loadSampleRawFiles(sampleId).find((entry) => entry.path === relative);
  if (!file) throw new Error(`missing ${sampleId}/${relative}`);
  return JSON.parse(file.text) as T;
}

describe("Zod v4 artifact schemas", () => {
  it("parses real bundled run, trace, findings, claims, audit, and sample index artifacts", () => {
    const run = readSampleJson("m1-baseline-vs-candidate", "run.json");
    const trace = readSampleJson("m1-baseline-vs-candidate", "traces/lost-response--candidate.json");
    const findings = readSampleJson("m1-baseline-vs-candidate", "findings/lost-response--candidate.json");
    const claims = readSampleJson("m1-baseline-vs-candidate", "claims/lost-response--candidate.json");
    const audit = readSampleJson("m1-baseline-vs-candidate", "audits/lost-response--candidate.json");
    const index = JSON.parse(readPublicFile("samples/index.json")) as unknown;

    expect(RunInfoSchema.safeParse(run).success).toBe(true);
    expect(TraceSchema.safeParse(trace).success).toBe(true);
    expect(EvaluationSchema.safeParse(findings).success).toBe(true);
    expect(ClaimRecordSchema.safeParse(claims).success).toBe(true);
    expect(ClaimAuditSchema.safeParse(audit).success).toBe(true);
    const parsedIndex = SampleIndexSchema.safeParse(index);
    expect(parsedIndex.success).toBe(true);
    if (parsedIndex.success) {
      expect(parsedIndex.data.samples.map((sample) => sample.expected_gate)).toEqual([
        "CLEAR",
        "BLOCK",
        "HOLD",
      ]);
    }
    expect(CalibrationSchema.safeParse({
      schema_version: 1,
      dataset_id: "calibration-demo",
      labeler_count: 1,
      synthetic: true,
      extractor_id: "deterministic-rules",
      extractor_version: "1.0.0",
      total_examples: 1,
      positive_examples: 1,
      negative_examples: 0,
      tp: 1,
      fp: 0,
      fn: 0,
      tn: 0,
      abstentions: 0,
      valid_grounded_claims: 1,
      total_emitted_claims: 1,
      leaked_negative_examples: 0,
      precision: 1,
      recall: 1,
      false_confirmation_leak_rate: null,
      abstention_rate: 0,
      span_grounding_validity_rate: 1,
      examples: [],
    }).success).toBe(true);
  });

  it("accepts forward-compatible extra fields including runtime.provider_id", () => {
    const trace = readSampleJson<Record<string, unknown>>(
      "m1-baseline-vs-candidate",
      "traces/slot-lost--candidate.json",
    );
    const manifest = trace.manifest as Record<string, unknown>;
    manifest.assistant_mode = "live_text";
    manifest.adapter_id = "openai-compat";
    manifest.model_id = "example-model";
    manifest.prompt_version = "p1";
    manifest.runtime = {
      base_url_scheme: "https",
      base_url_host: "api.example.test",
      timeout_s: 30,
      max_wall_clock_s: 90,
      max_turns: 4,
      max_tool_calls: 6,
      turns_used: 2,
      tool_calls_used: 1,
      elapsed_ms: 1234,
      error_kind: null,
      error_message: null,
      provider_id: "openrouter",
      future_flag: true,
    };
    manifest.usage = {
      reported: true,
      reported_turns: 2,
      total_turns: 2,
      prompt_tokens: 10,
      completion_tokens: 20,
      total_tokens: 30,
      source: "provider_reported",
    };
    trace.future_audio = { clip: "deferred-to-m4" };

    const parsed = TraceSchema.safeParse(trace);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.manifest.runtime?.provider_id).toBe("openrouter");
      expect((parsed.data as Record<string, unknown>).future_audio).toEqual({
        clip: "deferred-to-m4",
      });
    }

    const run = readSampleJson<Record<string, unknown>>(
      "m1-baseline-vs-candidate",
      "run.json",
    );
    run.future_release_decision = { decision: "Clear" };
    const parsedRun = RunInfoSchema.safeParse(run);
    expect(parsedRun.success).toBe(true);
    if (parsedRun.success) {
      expect((parsedRun.data as Record<string, unknown>).future_release_decision).toEqual({
        decision: "Clear",
      });
    }
  });

  it("rejects wrong schema_version and invalid verdict values with exact paths", () => {
    const run = readSampleJson<Record<string, unknown>>(
      "m1-baseline-vs-candidate",
      "run.json",
    );
    run.schema_version = 2;
    const runParsed = RunInfoSchema.safeParse(run);
    expect(runParsed.success).toBe(false);
    if (!runParsed.success) {
      expect(runParsed.error.issues.some((issue) => issue.path.join(".") === "schema_version")).toBe(true);
    }

    const trace = readSampleJson<Record<string, unknown>>(
      "m1-baseline-vs-candidate",
      "traces/slot-lost--candidate.json",
    );
    (trace.manifest as Record<string, unknown>).schema_version = 2;
    const traceParsed = TraceSchema.safeParse(trace);
    expect(traceParsed.success).toBe(false);
    if (!traceParsed.success) {
      expect(
        traceParsed.error.issues.some((issue) => issue.path.join(".") === "manifest.schema_version"),
      ).toBe(true);
    }

    const findings = readSampleJson<Record<string, unknown>>(
      "m1-baseline-vs-candidate",
      "findings/slot-lost--candidate.json",
    );
    findings.verdict = "Maybe";
    const evaluationParsed = EvaluationSchema.safeParse(findings);
    expect(evaluationParsed.success).toBe(false);
    if (!evaluationParsed.success) {
      expect(evaluationParsed.error.issues.some((issue) => issue.path.join(".") === "verdict")).toBe(true);
    }

    const claims = readSampleJson<Record<string, unknown>>(
      "m1-baseline-vs-candidate",
      "claims/lost-response--candidate.json",
    );
    claims.schema_version = 2;
    expect(ClaimRecordSchema.safeParse(claims).success).toBe(false);

    const audit = readSampleJson<Record<string, unknown>>(
      "m1-baseline-vs-candidate",
      "audits/lost-response--candidate.json",
    );
    audit.schema_version = 2;
    expect(ClaimAuditSchema.safeParse(audit).success).toBe(false);

    const index = JSON.parse(readPublicFile("samples/index.json")) as {
      samples: Array<Record<string, unknown>>;
    };
    index.samples[0]!.expected_gate = "MAYBE";
    expect(SampleIndexSchema.safeParse(index).success).toBe(false);
  });

  it("preserves malformed rows inside claims[] for visible incomplete handling", () => {
    const record = {
      schema_version: 1,
      attempt_id: "lost-response--candidate",
      extractor_id: "deterministic-rules",
      extractor_version: "1.0.0",
      claims: [
        {
          claim_id: "claim-1",
          kind: "confirmed_change",
          event_id: "evt-006",
          slot_id: "friday_10",
          start: 69,
          end: 95,
          quote: "Friday, January 8 at 10:00",
        },
        "not-an-object",
        { claim_id: 42, kind: "confirmed_change", start: true, end: 3, quote: "" },
        {
          claim_id: "claim-2",
          kind: "confirmed_change",
          event_id: "evt-006",
          slot_id: "friday_10",
          start: 20,
          end: 10,
          quote: "reversed",
        },
      ],
    };
    const parsed = ClaimRecordSchema.safeParse(record);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.claims).toHaveLength(4);
    const rows = parsed.data.claims.map((row, index) => parseClaimRow(row, index));
    expect(rows[0]!.valid).toBe(true);
    expect(rows[0]!.claim?.claim_id).toBe("claim-1");
    expect(rows[1]!.valid).toBe(false);
    expect(rows[1]!.error).toBeTruthy();
    expect(rows[2]!.valid).toBe(false);
    expect(rows[2]!.error).toBeTruthy();
    expect(rows[3]!.valid).toBe(false);
    expect(rows[3]!.error).toContain("greater than start");
  });
});
