import {
  CalibrationSchema,
  ClaimAuditSchema,
  ClaimRecordSchema,
  EvaluationSchema,
  RunInfoSchema,
  SampleIndexSchema,
  TraceSchema,
  parseClaimRow,
  type AttemptSummary,
  type CalibrationReport,
  type ClaimAudit,
  type ClaimRecord,
  type Evaluation,
  type ParsedClaimRow,
  type RunInfo,
  type SampleEntry,
  type SampleIndex,
  type Trace,
  type TraceEvent,
  type TraceManifest,
} from "./schemas";

export type ArtifactLevel = "invalid" | "incomplete";

export interface ArtifactIssue {
  level: ArtifactLevel;
  file: string;
  path: string;
  message: string;
}

export type RunSourceKind = "sample" | "folder" | "files";

export interface RunSource {
  kind: RunSourceKind;
  label: string;
  sampleId?: string;
}

export interface LoadedAttempt {
  attempt_id: string;
  case_id: string;
  build_id: string;
  seed: number;
  repetition: number;
  manifest: TraceManifest | null;
  events: TraceEvent[];
  evaluation: Evaluation | null;
  summary: AttemptSummary | null;
  claims: ClaimRecord | null;
  audit: ClaimAudit | null;
  parsedClaims: ParsedClaimRow[];
  traceAvailable: boolean;
  findingsAvailable: boolean;
  claimsAvailable: boolean;
  auditAvailable: boolean;
  issues: ArtifactIssue[];
}

export interface LoadedRun {
  source: RunSource;
  run: RunInfo;
  attempts: LoadedAttempt[];
  calibration: CalibrationReport | null;
  fingerprint: string;
  issues: ArtifactIssue[];
  invalid: boolean;
}

export interface LoadResult {
  ok: boolean;
  run: LoadedRun | null;
  issues: ArtifactIssue[];
  label: string;
}

export interface RawArtifactFile {
  path: string;
  text: string;
}

type ArtifactKind = "run" | "trace" | "findings" | "claims" | "audit" | "calibration" | "unknown";

interface ParsedArtifact {
  path: string;
  stem: string;
  kind: ArtifactKind;
  value: unknown;
}

interface RunParse {
  run: RunInfo;
  file: string;
}

interface TraceParse {
  trace: Trace;
  file: string;
}

interface FindingsParse {
  evaluation: Evaluation;
  file: string;
}

interface ClaimsParse {
  record: ClaimRecord;
  parsedRows: ParsedClaimRow[];
  file: string;
}

interface AuditParse {
  audit: ClaimAudit;
  file: string;
}

interface CalibrationParse {
  report: CalibrationReport;
  file: string;
}

const SOURCES = ["conversation", "transport", "calendar"] as const;

export function safeSlug(value: string): string {
  const slug = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "");
  return slug || "attempt";
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

function fileStem(path: string): string {
  const name = normalizePath(path).split("/").pop() ?? path;
  return name.toLowerCase().endsWith(".json") ? name.slice(0, -5) : name;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "JSON could not be parsed",
    };
  }
}

function zodIssues(error: { issues: Array<{ path: PropertyKey[]; message: string }> }, file: string): ArtifactIssue[] {
  return error.issues.map((issue) => ({
    level: "invalid" as const,
    file,
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
}

function classifyArtifact(path: string, parsed: unknown): ArtifactKind {
  const segments = normalizePath(path).split("/");
  const name = segments[segments.length - 1] ?? "";
  const parent = segments.length >= 2 ? (segments[segments.length - 2] ?? "") : "";
  if (name === "run.json") return "run";
  if (name === "calibration.json") return "calibration";
  if (parent === "traces") return "trace";
  if (parent === "findings") return "findings";
  if (parent === "claims") return "claims";
  if (parent === "audits") return "audit";
  if (isRecord(parsed)) {
    if ("manifest" in parsed && "events" in parsed) return "trace";
    if (
      parsed.mode === "audit-claims" ||
      ("results" in parsed && "verdict" in parsed && "claim_record_attempt_id" in parsed)
    ) {
      return "audit";
    }
    if ("schema_version" in parsed && Array.isArray(parsed.claims)) return "claims";
    if ("findings" in parsed && "verdict" in parsed && "attempt_id" in parsed) return "findings";
  }
  return "unknown";
}

function fnv1a(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function fingerprintRun(run: RunInfo, attempts: LoadedAttempt[]): string {
  const rows = attempts
    .slice()
    .sort((left, right) => left.attempt_id.localeCompare(right.attempt_id))
    .map(
      (attempt) =>
        `${attempt.attempt_id}|${attempt.case_id}|${attempt.build_id}|${attempt.events.length}|${
          attempt.evaluation?.verdict ?? "none"
        }|${attempt.claims?.claims.length ?? "none"}`,
    );
  const canonical = [`sha=${run.source_sha ?? ""}`, `schema=${run.schema_version}`, ...rows].join("\n");
  return `fnv1a-${fnv1a(canonical, 0x811c9dc5)}${fnv1a(canonical, 0x9e3779b9)}`;
}

interface InternalAttemptCollections {
  traces: Map<string, TraceParse>;
  findings: Map<string, FindingsParse>;
  claims: Map<string, ClaimsParse>;
  audits: Map<string, AuditParse>;
  calibration: CalibrationParse | null;
}

function parseRunInfo(parsed: unknown, file: string): { ok: true; value: RunParse } | { ok: false; issues: ArtifactIssue[] } {
  const result = RunInfoSchema.safeParse(parsed);
  if (!result.success) {
    return { ok: false, issues: zodIssues(result.error, file) };
  }
  return { ok: true, value: { run: result.data, file } };
}

function parseTrace(parsed: unknown, file: string): { ok: true; value: TraceParse } | { ok: false; issues: ArtifactIssue[] } {
  const result = TraceSchema.safeParse(parsed);
  if (!result.success) {
    return { ok: false, issues: zodIssues(result.error, file) };
  }
  return { ok: true, value: { trace: result.data, file } };
}

function parseFindings(parsed: unknown, file: string): { ok: true; value: FindingsParse } | { ok: false; issues: ArtifactIssue[] } {
  const result = EvaluationSchema.safeParse(parsed);
  if (!result.success) {
    return { ok: false, issues: zodIssues(result.error, file) };
  }
  return { ok: true, value: { evaluation: result.data, file } };
}

function parseClaims(parsed: unknown, file: string): { ok: true; value: ClaimsParse } | { ok: false; issues: ArtifactIssue[] } {
  const result = ClaimRecordSchema.safeParse(parsed);
  if (!result.success) {
    return { ok: false, issues: zodIssues(result.error, file) };
  }
  const parsedRows = result.data.claims.map((row, index) => parseClaimRow(row, index));
  return { ok: true, value: { record: result.data, parsedRows, file } };
}

function parseAudit(parsed: unknown, file: string): { ok: true; value: AuditParse } | { ok: false; issues: ArtifactIssue[] } {
  const result = ClaimAuditSchema.safeParse(parsed);
  if (!result.success) {
    return { ok: false, issues: zodIssues(result.error, file) };
  }
  return { ok: true, value: { audit: result.data, file } };
}

function parseCalibration(parsed: unknown, file: string): { ok: true; value: CalibrationParse } | { ok: false; issues: ArtifactIssue[] } {
  const result = CalibrationSchema.safeParse(parsed);
  if (!result.success) {
    return { ok: false, issues: zodIssues(result.error, file) };
  }
  return { ok: true, value: { report: result.data, file } };
}

export function parseArtifactFiles(rawFiles: RawArtifactFile[], source: RunSource): LoadResult {
  const issues: ArtifactIssue[] = [];
  const parsedArtifacts: ParsedArtifact[] = [];
  const runParses: RunParse[] = [];

  for (const rawFile of rawFiles.slice().sort((a, b) => a.path.localeCompare(b.path))) {
    const path = normalizePath(rawFile.path);
    if (!path.toLowerCase().endsWith(".json")) {
      continue;
    }
    const json = parseJson(rawFile.text);
    if (!json.ok) {
      issues.push({
        level: "invalid",
        file: path,
        path: "",
        message: `Invalid JSON: ${json.error}`,
      });
      continue;
    }
    parsedArtifacts.push({
      path,
      stem: fileStem(path),
      kind: classifyArtifact(path, json.value),
      value: json.value,
    });
  }

  const collections: InternalAttemptCollections = {
    traces: new Map(),
    findings: new Map(),
    claims: new Map(),
    audits: new Map(),
    calibration: null,
  };

  for (const artifact of parsedArtifacts) {
    if (artifact.kind === "run") {
      const parsed = parseRunInfo(artifact.value, artifact.path);
      if (!parsed.ok) {
        issues.push(...parsed.issues);
      } else {
        runParses.push(parsed.value);
      }
    } else if (artifact.kind === "trace") {
      const parsed = parseTrace(artifact.value, artifact.path);
      if (!parsed.ok) {
        issues.push(...parsed.issues);
        continue;
      }
      const attemptId = parsed.value.trace.manifest.attempt_id;
      if (collections.traces.has(attemptId)) {
        issues.push({
          level: "invalid",
          file: artifact.path,
          path: "manifest.attempt_id",
          message: `Duplicate trace for attempt_id '${attemptId}'.`,
        });
        continue;
      }
      collections.traces.set(attemptId, parsed.value);
    } else if (artifact.kind === "findings") {
      const parsed = parseFindings(artifact.value, artifact.path);
      if (!parsed.ok) {
        issues.push(...parsed.issues);
        continue;
      }
      const attemptId = parsed.value.evaluation.attempt_id;
      if (collections.findings.has(attemptId)) {
        issues.push({
          level: "invalid",
          file: artifact.path,
          path: "attempt_id",
          message: `Duplicate findings document for attempt_id '${attemptId}'.`,
        });
        continue;
      }
      collections.findings.set(attemptId, parsed.value);
    } else if (artifact.kind === "claims") {
      const parsed = parseClaims(artifact.value, artifact.path);
      if (!parsed.ok) {
        issues.push(...parsed.issues);
        continue;
      }
      const attemptId = parsed.value.record.attempt_id;
      if (collections.claims.has(attemptId)) {
        issues.push({
          level: "invalid",
          file: artifact.path,
          path: "attempt_id",
          message: `Duplicate claim record for attempt_id '${attemptId}'.`,
        });
        continue;
      }
      collections.claims.set(attemptId, parsed.value);
    } else if (artifact.kind === "audit") {
      const parsed = parseAudit(artifact.value, artifact.path);
      if (!parsed.ok) {
        issues.push(...parsed.issues);
        continue;
      }
      const attemptId = parsed.value.audit.attempt_id;
      if (collections.audits.has(attemptId)) {
        issues.push({
          level: "invalid",
          file: artifact.path,
          path: "attempt_id",
          message: `Duplicate claim audit for attempt_id '${attemptId}'.`,
        });
        continue;
      }
      collections.audits.set(attemptId, parsed.value);
    } else if (artifact.kind === "calibration") {
      const parsed = parseCalibration(artifact.value, artifact.path);
      if (!parsed.ok) {
        issues.push(...parsed.issues);
        continue;
      }
      if (collections.calibration) {
        issues.push({
          level: "invalid",
          file: artifact.path,
          path: "",
          message: "Duplicate calibration.json artifact.",
        });
      } else {
        collections.calibration = parsed.value;
      }
    } else {
      const segments = artifact.path.split("/");
      const parent = segments.length >= 2 ? segments[segments.length - 2] : "";
      if (parent === "traces" || parent === "findings" || parent === "claims" || parent === "audits") {
        issues.push({
          level: "invalid",
          file: artifact.path,
          path: "",
          message: `Unrecognized ${parent}/ artifact structure.`,
        });
      }
    }
  }

  if (runParses.length > 1) {
    issues.push({
      level: "invalid",
      file: runParses[1]?.file ?? "run.json",
      path: "",
      message: "Multiple run.json artifacts were selected; load one run at a time.",
    });
  }
  if (runParses.length === 0) {
    if (!issues.some((issue) => issue.level === "invalid")) {
      issues.push({
        level: "invalid",
        file: "run.json",
        path: "",
        message: "run.json is required to load a CallBench run.",
      });
    }
    return { ok: false, run: null, issues, label: source.label };
  }
  const runParse = runParses[0]!;
  const run = runParse.run;

  // Cross-check files that share a filename stem: a mismatched attempt_id is an
  // explicit invalid artifact, not a silent overwrite.
  const stemOwners = new Map<string, { attemptId: string; file: string }[]>();
  const registerStem = (stem: string, attemptId: string, file: string) => {
    const rows = stemOwners.get(stem) ?? [];
    rows.push({ attemptId, file });
    stemOwners.set(stem, rows);
  };
  for (const parsed of collections.traces.values()) {
    registerStem(fileStem(parsed.file), parsed.trace.manifest.attempt_id, parsed.file);
  }
  for (const parsed of collections.findings.values()) {
    registerStem(fileStem(parsed.file), parsed.evaluation.attempt_id, parsed.file);
  }
  for (const parsed of collections.claims.values()) {
    registerStem(fileStem(parsed.file), parsed.record.attempt_id, parsed.file);
  }
  for (const parsed of collections.audits.values()) {
    registerStem(fileStem(parsed.file), parsed.audit.attempt_id, parsed.file);
  }
  for (const rows of stemOwners.values()) {
    const first = rows[0];
    if (!first) continue;
    for (const row of rows.slice(1)) {
      if (row.attemptId !== first.attemptId) {
        issues.push({
          level: "invalid",
          file: row.file,
          path: "attempt_id",
          message: `attempt_id '${row.attemptId}' does not match '${first.attemptId}' in ${first.file}.`,
        });
      }
    }
  }

  // Duplicate attempt ids in run.json are invalid.
  const summaries = new Map<string, { summary: AttemptSummary; index: number }>();
  run.attempts.forEach((summary, index) => {
    if (summaries.has(summary.attempt_id)) {
      issues.push({
        level: "invalid",
        file: runParse.file,
        path: `attempts[${index}].attempt_id`,
        message: `Duplicate attempt_id '${summary.attempt_id}' in run.json.`,
      });
    } else {
      summaries.set(summary.attempt_id, { summary, index });
    }
  });

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const attempt of run.attempts) {
    if (!seen.has(attempt.attempt_id)) {
      seen.add(attempt.attempt_id);
      orderedIds.push(attempt.attempt_id);
    }
  }
  for (const attemptId of [...collections.traces.keys()].sort()) {
    if (!seen.has(attemptId)) {
      seen.add(attemptId);
      orderedIds.push(attemptId);
    }
  }
  for (const map of [collections.findings, collections.claims, collections.audits]) {
    for (const attemptId of [...map.keys()].sort()) {
      const parsed = map.get(attemptId);
      if (!seen.has(attemptId)) {
        issues.push({
          level: "incomplete",
          file: parsed?.file ?? attemptId,
          path: "attempt_id",
          message: `attempt_id '${attemptId}' has no matching run.json attempt or trace; artifact was not attached.`,
        });
      }
    }
  }

  const attempts: LoadedAttempt[] = [];
  for (const attemptId of orderedIds) {
    const summaryEntry = summaries.get(attemptId);
    const summary = summaryEntry?.summary ?? null;
    const traceParse = collections.traces.get(attemptId) ?? null;
    const findingsParse = collections.findings.get(attemptId) ?? null;
    const claimsParse = collections.claims.get(attemptId) ?? null;
    const auditParse = collections.audits.get(attemptId) ?? null;
    const slug = safeSlug(attemptId);
    const attemptIssues: ArtifactIssue[] = [];

    const manifest = traceParse?.trace.manifest ?? null;
    const events = traceParse?.trace.events ?? [];

    if (!traceParse) {
      attemptIssues.push({
        level: "incomplete",
        file: `traces/${slug}.json`,
        path: "",
        message: `Trace file is missing for attempt '${attemptId}'; pairing falls back to attempt_id.`,
      });
    }
    if (!summary) {
      attemptIssues.push({
        level: "incomplete",
        file: traceParse?.file ?? `traces/${slug}.json`,
        path: "",
        message: `Attempt '${attemptId}' is present in artifacts but not listed in run.json attempts[].`,
      });
    }

    if (traceParse && summary) {
      if (manifest?.case_id !== summary.case_id) {
        attemptIssues.push({
          level: "invalid",
          file: traceParse.file,
          path: "manifest.case_id",
          message: `manifest.case_id '${manifest?.case_id ?? ""}' does not match run.json case_id '${summary.case_id}'.`,
        });
      }
      if (manifest?.build_id !== summary.build_id) {
        attemptIssues.push({
          level: "invalid",
          file: traceParse.file,
          path: "manifest.build_id",
          message: `manifest.build_id '${manifest?.build_id ?? ""}' does not match run.json build_id '${summary.build_id}'.`,
        });
      }
    }

    if (findingsParse && summary && findingsParse.evaluation.verdict !== summary.verdict) {
      attemptIssues.push({
        level: "invalid",
        file: findingsParse.file,
        path: "verdict",
        message: `findings verdict '${findingsParse.evaluation.verdict}' does not match run.json verdict '${summary.verdict}'.`,
      });
    }
    if (findingsParse && manifest) {
      if (findingsParse.evaluation.case_id !== manifest.case_id) {
        attemptIssues.push({
          level: "invalid",
          file: findingsParse.file,
          path: "case_id",
          message: `findings case_id '${findingsParse.evaluation.case_id}' does not match trace manifest.case_id '${manifest.case_id}'.`,
        });
      }
      if (findingsParse.evaluation.build_id !== manifest.build_id) {
        attemptIssues.push({
          level: "invalid",
          file: findingsParse.file,
          path: "build_id",
          message: `findings build_id '${findingsParse.evaluation.build_id}' does not match trace manifest.build_id '${manifest.build_id}'.`,
        });
      }
    }

    if (!findingsParse) {
      attemptIssues.push({
        level: "incomplete",
        file: `findings/${slug}.json`,
        path: "",
        message: `Saved findings file is missing for attempt '${attemptId}'; the evaluator verdict is unavailable.`,
      });
    }
    if (!claimsParse) {
      attemptIssues.push({
        level: "incomplete",
        file: `claims/${slug}.json`,
        path: "",
        message: `Claim record is missing for attempt '${attemptId}'.`,
      });
    } else {
      for (const row of claimsParse.parsedRows) {
        if (!row.valid) {
          attemptIssues.push({
            level: "incomplete",
            file: claimsParse.file,
            path: `claims[${row.index}]`,
            message: `Unparseable claim row: ${row.error ?? "invalid claim shape"}`,
          });
        }
      }
    }
    if (!auditParse) {
      attemptIssues.push({
        level: "incomplete",
        file: `audits/${slug}.json`,
        path: "",
        message: `Claim audit is missing for attempt '${attemptId}'.`,
      });
    }

    if (manifest) {
      if (
        auditParse &&
        claimsParse &&
        auditParse.audit.claim_record_attempt_id !== claimsParse.record.attempt_id
      ) {
        attemptIssues.push({
          level: "incomplete",
          file: auditParse.file,
          path: "claim_record_attempt_id",
          message: `Audit claim_record_attempt_id '${auditParse.audit.claim_record_attempt_id}' does not match claim record attempt_id '${claimsParse.record.attempt_id}'.`,
        });
      }
      if (!manifest.attempt_completed) {
        attemptIssues.push({
          level: "incomplete",
          file: traceParse?.file ?? `traces/${slug}.json`,
          path: "manifest.attempt_completed",
          message: "Attempt did not record completion (attempt_completed=false).",
        });
      }
      for (const sourceName of SOURCES) {
        const flag = manifest.evidence_completeness?.[sourceName];
        if (flag === undefined) {
          attemptIssues.push({
            level: "incomplete",
            file: traceParse?.file ?? `traces/${slug}.json`,
            path: `manifest.evidence_completeness.${sourceName}`,
            message: `Evidence completeness flag '${sourceName}' is missing.`,
          });
        } else if (flag === false) {
          attemptIssues.push({
            level: "incomplete",
            file: traceParse?.file ?? `traces/${slug}.json`,
            path: `manifest.evidence_completeness.${sourceName}`,
            message: `Evidence source '${sourceName}' is marked incomplete (false).`,
          });
        }
      }

      const eventIds = new Set(events.map((event) => event.event_id));
      const reportedMissing = new Set<string>();
      const noteCitation = (file: string, path: string, eventId: string, context: string) => {
        if (eventIds.has(eventId) || reportedMissing.has(eventId)) return;
        reportedMissing.add(eventId);
        attemptIssues.push({
          level: "incomplete",
          file,
          path,
          message: `${context} cites event '${eventId}', which is unavailable in the trace.`,
        });
      };
      if (findingsParse) {
        findingsParse.evaluation.findings.forEach((finding, findingIndex) => {
          finding.citations.forEach((eventId, citationIndex) => {
            noteCitation(
              findingsParse.file,
              `findings[${findingIndex}].citations[${citationIndex}]`,
              eventId,
              `Finding '${finding.rule_id}'`,
            );
          });
        });
      }
      if (claimsParse) {
        claimsParse.parsedRows.forEach((row) => {
          if (row.valid && row.claim) {
            noteCitation(
              claimsParse.file,
              `claims[${row.index}].event_id`,
              row.claim.event_id,
              `Claim '${row.claim.claim_id}'`,
            );
          }
        });
      }
      if (auditParse) {
        auditParse.audit.results.forEach((result, resultIndex) => {
          if (result.event_id) {
            noteCitation(
              auditParse.file,
              `results[${resultIndex}].event_id`,
              result.event_id,
              `Claim audit result '${result.claim_id ?? "(no claim_id)"}'`,
            );
          }
          result.citations.forEach((eventId, citationIndex) => {
            noteCitation(
              auditParse.file,
              `results[${resultIndex}].citations[${citationIndex}]`,
              eventId,
              `Claim audit result '${result.claim_id ?? "(no claim_id)"}'`,
            );
          });
        });
      }
    }

    issues.push(...attemptIssues);
    attempts.push({
      attempt_id: attemptId,
      case_id: manifest?.case_id ?? summary?.case_id ?? "unknown",
      build_id: manifest?.build_id ?? summary?.build_id ?? "unknown",
      seed: manifest?.seed ?? 0,
      repetition: manifest?.repetition ?? 1,
      manifest,
      events,
      evaluation: findingsParse?.evaluation ?? null,
      summary,
      claims: claimsParse?.record ?? null,
      audit: auditParse?.audit ?? null,
      parsedClaims: claimsParse?.parsedRows ?? [],
      traceAvailable: traceParse !== null,
      findingsAvailable: findingsParse !== null,
      claimsAvailable: claimsParse !== null,
      auditAvailable: auditParse !== null,
      issues: attemptIssues,
    });
  }

  const invalid = issues.some((issue) => issue.level === "invalid");
  if (invalid) {
    return { ok: false, run: null, issues, label: source.label };
  }

  const loaded: LoadedRun = {
    source,
    run,
    attempts,
    calibration: collections.calibration?.report ?? null,
    fingerprint: fingerprintRun(run, attempts),
    issues,
    invalid: false,
  };
  return { ok: true, run: loaded, issues, label: source.label };
}

function joinBase(baseUrl: string, relativePath: string): string {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return `${base}${relativePath.replace(/^\.?\//, "")}`;
}

function fetchFailure(file: string, error: unknown): ArtifactIssue {
  return {
    level: "invalid",
    file,
    path: "",
    message: `Could not fetch ${file}: ${error instanceof Error ? error.message : String(error)}`,
  };
}

export interface SampleIndexResult {
  ok: boolean;
  index: SampleIndex | null;
  issues: ArtifactIssue[];
}

export async function loadSampleIndex(
  fetchImpl: typeof fetch = fetch,
  baseUrl: string = import.meta.env.BASE_URL ?? "./",
): Promise<SampleIndexResult> {
  const file = "samples/index.json";
  let response: Response;
  try {
    response = await fetchImpl(joinBase(baseUrl, file));
  } catch (error) {
    return { ok: false, index: null, issues: [fetchFailure(file, error)] };
  }
  if (!response.ok) {
    return {
      ok: false,
      index: null,
      issues: [
        {
          level: "invalid",
          file,
          path: "",
          message: `Fetch failed with HTTP ${response.status}.`,
        },
      ],
    };
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    return { ok: false, index: null, issues: [fetchFailure(file, error)] };
  }
  const json = parseJson(text);
  if (!json.ok) {
    return {
      ok: false,
      index: null,
      issues: [{ level: "invalid", file, path: "", message: `Invalid JSON: ${json.error}` }],
    };
  }
  const parsed = SampleIndexSchema.safeParse(json.value);
  if (!parsed.success) {
    return { ok: false, index: null, issues: zodIssues(parsed.error, file) };
  }
  return { ok: true, index: parsed.data, issues: [] };
}

export async function loadBundledSample(
  sample: SampleEntry,
  fetchImpl: typeof fetch = fetch,
  baseUrl: string = import.meta.env.BASE_URL ?? "./",
): Promise<LoadResult> {
  const label = sample.title;
  const rawFiles: RawArtifactFile[] = [];
  const fetchInvalid: ArtifactIssue[] = [];
  const runPath = `${sample.path.replace(/\/+$/, "")}/run.json`;

  let runText: string;
  try {
    const response = await fetchImpl(joinBase(baseUrl, runPath));
    if (!response.ok) {
      return {
        ok: false,
        run: null,
        issues: [
          {
            level: "invalid",
            file: "run.json",
            path: "",
            message: `Fetch failed with HTTP ${response.status} for ${runPath}.`,
          },
        ],
        label,
      };
    }
    runText = await response.text();
  } catch (error) {
    return { ok: false, run: null, issues: [fetchFailure("run.json", error)], label };
  }
  rawFiles.push({ path: "run.json", text: runText });

  const runJson = parseJson(runText);
  if (!runJson.ok) {
    return {
      ok: false,
      run: null,
      issues: [{ level: "invalid", file: "run.json", path: "", message: `Invalid JSON: ${runJson.error}` }],
      label,
    };
  }
  const runParsed = RunInfoSchema.safeParse(runJson.value);
  if (!runParsed.success) {
    return { ok: false, run: null, issues: zodIssues(runParsed.error, "run.json"), label };
  }

  const attemptIds = runParsed.data.attempts.map((attempt) => attempt.attempt_id);
  const relativeDirs = ["traces", "findings", "claims", "audits"] as const;

  for (const attemptId of attemptIds) {
    const slug = safeSlug(attemptId);
    for (const dir of relativeDirs) {
      const relativePath = `${dir}/${slug}.json`;
      const url = joinBase(baseUrl, `${sample.path.replace(/\/+$/, "")}/${relativePath}`);
      try {
        const response = await fetchImpl(url);
        if (response.ok) {
          rawFiles.push({ path: relativePath, text: await response.text() });
        } else if (response.status !== 404) {
          fetchInvalid.push({
            level: "invalid",
            file: relativePath,
            path: "",
            message: `Fetch failed with HTTP ${response.status}.`,
          });
        }
      } catch (error) {
        fetchInvalid.push(fetchFailure(relativePath, error));
      }
    }
  }

  if (fetchInvalid.length > 0) {
    return { ok: false, run: null, issues: fetchInvalid, label };
  }

  return parseArtifactFiles(rawFiles, { kind: "sample", label, sampleId: sample.id });
}

function relativePathOf(file: File): string {
  const withPath = file as File & { webkitRelativePath?: string };
  return normalizePath(
    withPath.webkitRelativePath && withPath.webkitRelativePath.length > 0
      ? withPath.webkitRelativePath
      : file.name,
  );
}

export async function loadFilesAsRun(files: File[], label?: string): Promise<LoadResult> {
  const list = Array.from(files);
  const jsonFiles = list.filter((file) => relativePathOf(file).toLowerCase().endsWith(".json"));
  const hasFolderPaths = list.some((file) => {
    const path = relativePathOf(file);
    return path.includes("/");
  });
  let sourceLabel = label;
  if (!sourceLabel) {
    if (hasFolderPaths) {
      const firstPath = relativePathOf(list[0] ?? jsonFiles[0] ?? new File([], "run.json"));
      const root = firstPath.split("/")[0];
      sourceLabel = root ? `Folder: ${root}` : "Local folder";
    } else {
      sourceLabel = `${jsonFiles.length} local JSON file${jsonFiles.length === 1 ? "" : "s"}`;
    }
  }
  const source: RunSource = {
    kind: hasFolderPaths ? "folder" : "files",
    label: sourceLabel,
  };
  if (list.length === 0) {
    return {
      ok: false,
      run: null,
      issues: [
        {
          level: "invalid",
          file: "(selection)",
          path: "",
          message: "No files were selected. Choose a CallBench run folder or JSON artifacts.",
        },
      ],
      label: source.label,
    };
  }
  if (jsonFiles.length === 0) {
    return {
      ok: false,
      run: null,
      issues: [
        {
          level: "invalid",
          file: "(selection)",
          path: "",
          message: "No .json artifact files were found in the selection.",
        },
      ],
      label: source.label,
    };
  }
  const rawFiles: RawArtifactFile[] = [];
  const readErrors: ArtifactIssue[] = [];
  for (const file of jsonFiles) {
    const path = relativePathOf(file);
    try {
      rawFiles.push({ path, text: await file.text() });
    } catch (error) {
      readErrors.push({
        level: "invalid",
        file: path,
        path: "",
        message: `Could not read file: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  if (readErrors.length > 0) {
    return { ok: false, run: null, issues: readErrors, label: source.label };
  }
  return parseArtifactFiles(rawFiles, source);
}
