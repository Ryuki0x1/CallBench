import { describe, expect, it, vi } from "vitest";
import {
  loadBundledSample,
  loadFilesAsRun,
  loadSampleIndex,
  parseArtifactFiles,
  type RawArtifactFile,
} from "@/lib/reader";
import {
  loadSampleRawFiles,
  mutateRawFile,
  readPublicFile,
  removeRawFile,
} from "@/test/fixtures";

function flatFilesWithRelativePaths(files: RawArtifactFile[], rootFolder?: string): File[] {
  return files.map((file) => {
    const content = new File([file.text], file.path.split("/").pop() ?? file.path, {
      type: "application/json",
    });
    if (rootFolder) {
      Object.defineProperty(content, "webkitRelativePath", {
        value: `${rootFolder}/${file.path}`,
        configurable: true,
      });
    }
    return content;
  });
}

describe("typed local-only artifact reader", () => {
  it("parses all three bundled samples with deterministic fingerprints and no invalid issues", () => {
    const expectedCounts: Record<string, number> = {
      "m1-baseline-vs-candidate": 4,
      "m3-seeded-regression": 6,
      "m3-missing-evidence-review": 4,
    };
    const fingerprints = new Set<string>();
    for (const [sampleId, count] of Object.entries(expectedCounts)) {
      const files = loadSampleRawFiles(sampleId);
      const first = parseArtifactFiles(files, { kind: "sample", label: sampleId, sampleId });
      const second = parseArtifactFiles(files, { kind: "sample", label: sampleId, sampleId });
      expect(first.ok).toBe(true);
      expect(first.run).not.toBeNull();
      expect(first.issues.filter((issue) => issue.level === "invalid")).toHaveLength(0);
      expect(first.run!.attempts).toHaveLength(count);
      expect(first.run!.fingerprint).toBe(second.run!.fingerprint);
      expect(first.run!.fingerprint).toMatch(/^fnv1a-[0-9a-f]{16}$/);
      fingerprints.add(first.run!.fingerprint);
    }
    expect(fingerprints.size).toBe(3);

    const missingEvidence = parseArtifactFiles(
      loadSampleRawFiles("m3-missing-evidence-review"),
      { kind: "sample", label: "missing" },
    );
    const incompleteMessages = missingEvidence
      .issues.filter((issue) => issue.level === "incomplete")
      .map((issue) => `${issue.file} ${issue.path} ${issue.message}`)
      .join("\n");
    expect(incompleteMessages).toMatch(/evidence_completeness\.calendar/);
  });

  it("supports webkitdirectory folder uploads and flat multi-file JSON fallback", async () => {
    const files = loadSampleRawFiles("m1-baseline-vs-candidate");
    const folderFiles = flatFilesWithRelativePaths(files, "m1-baseline-vs-candidate");
    const folderResult = await loadFilesAsRun(folderFiles);
    expect(folderResult.ok).toBe(true);
    expect(folderResult.run!.source.kind).toBe("folder");
    expect(folderResult.run!.source.label).toBe("Folder: m1-baseline-vs-candidate");
    expect(folderResult.run!.attempts).toHaveLength(4);

    // Flat multi-file selection loses directory names; content shape classification recovers artifacts.
    const flatFiles = flatFilesWithRelativePaths(files);
    const flatResult = await loadFilesAsRun(flatFiles);
    expect(flatResult.ok).toBe(true);
    expect(flatResult.run!.source.kind).toBe("files");
    expect(flatResult.run!.source.label).toBe(`${files.length} local JSON files`);
    expect(flatResult.run!.attempts).toHaveLength(4);
    expect(flatResult.run!.attempts.every((attempt) => attempt.evaluation !== null)).toBe(true);
    expect(flatResult.run!.attempts.every((attempt) => attempt.auditAvailable)).toBe(true);
  });

  it("reports invalid JSON and schema_version mismatches with exact file paths", () => {
    const files = loadSampleRawFiles("m1-baseline-vs-candidate");

    const corrupt = files.map((file) =>
      file.path === "traces/slot-lost--baseline.json"
        ? { path: file.path, text: "{not valid json" }
        : file,
    );
    const corruptResult = parseArtifactFiles(corrupt, { kind: "folder", label: "corrupt" });
    expect(corruptResult.ok).toBe(false);
    expect(corruptResult.run).toBeNull();
    const corruptIssue = corruptResult.issues.find(
      (issue) => issue.file === "traces/slot-lost--baseline.json",
    );
    expect(corruptIssue?.level).toBe("invalid");
    expect(corruptIssue?.message).toMatch(/Invalid JSON/);

    const wrongRunVersion = mutateRawFile(files, "run.json", (value) => ({
      ...(value as Record<string, unknown>),
      schema_version: 2,
    }));
    const wrongRunResult = parseArtifactFiles(wrongRunVersion, { kind: "folder", label: "v2" });
    expect(wrongRunResult.ok).toBe(false);
    const runIssue = wrongRunResult.issues.find((issue) => issue.file === "run.json");
    expect(runIssue?.level).toBe("invalid");
    expect(runIssue?.path).toBe("schema_version");
    expect(runIssue?.message).toBeTruthy();

    const wrongTraceVersion = mutateRawFile(
      files,
      "traces/slot-lost--baseline.json",
      (value) => {
        const trace = value as { manifest: Record<string, unknown> };
        trace.manifest.schema_version = 2;
        return trace;
      },
    );
    const wrongTraceResult = parseArtifactFiles(wrongTraceVersion, {
      kind: "folder",
      label: "trace-v2",
    });
    expect(wrongTraceResult.ok).toBe(false);
    const traceIssue = wrongTraceResult.issues.find(
      (issue) => issue.file === "traces/slot-lost--baseline.json" && issue.path === "manifest.schema_version",
    );
    expect(traceIssue?.level).toBe("invalid");

    const missingRun = files.filter((file) => file.path !== "run.json");
    const missingRunResult = parseArtifactFiles(missingRun, { kind: "folder", label: "no-run" });
    expect(missingRunResult.ok).toBe(false);
    expect(missingRunResult.issues.some((issue) => issue.file === "run.json" && /required/i.test(issue.message))).toBe(true);
  });

  it("reports mismatched attempt_id across same-stem artifacts as invalid", () => {
    const files = mutateRawFile(
      loadSampleRawFiles("m1-baseline-vs-candidate"),
      "findings/slot-lost--baseline.json",
      (value) => ({
        ...(value as Record<string, unknown>),
        attempt_id: "different-attempt",
      }),
    );
    const result = parseArtifactFiles(files, { kind: "folder", label: "mismatch" });
    expect(result.ok).toBe(false);
    const mismatch = result.issues.find(
      (issue) => issue.level === "invalid" && issue.path === "attempt_id",
    );
    expect(mismatch).toBeTruthy();
    expect(mismatch?.message).toMatch(/does not match/);
  });

  it("surfaces incomplete artifacts without hiding partial runs", () => {
    const files = loadSampleRawFiles("m1-baseline-vs-candidate");
    const missingClaims = removeRawFile(files, "claims/slot-lost--candidate.json");
    const result = parseArtifactFiles(missingClaims, { kind: "folder", label: "partial" });
    expect(result.ok).toBe(true);
    const attempt = result.run!.attempts.find((entry) => entry.attempt_id === "slot-lost--candidate")!;
    expect(attempt.claimsAvailable).toBe(false);
    expect(attempt.issues.some((issue) => issue.path === "" && /Claim record is missing/.test(issue.message))).toBe(true);
    expect(result.issues.some((issue) => issue.level === "incomplete" && issue.file === "claims/slot-lost--candidate.json")).toBe(true);

    const incompleteAttempt = mutateRawFile(files, "traces/slot-lost--candidate.json", (value) => {
      const trace = value as { manifest: Record<string, unknown> };
      trace.manifest.attempt_completed = false;
      return trace;
    });
    const incompleteResult = parseArtifactFiles(incompleteAttempt, { kind: "folder", label: "incomplete" });
    expect(incompleteResult.ok).toBe(true);
    const attemptIssue = incompleteResult.issues.find(
      (issue) => issue.path === "manifest.attempt_completed",
    );
    expect(attemptIssue?.level).toBe("incomplete");
    expect(attemptIssue?.message).toMatch(/did not record completion/);

    const missingCitedEvent = mutateRawFile(
      files,
      "findings/slot-lost--baseline.json",
      (value) => {
        const doc = value as { findings: Array<{ citations: string[] }> };
        doc.findings[0]!.citations.push("evt-999");
        return doc;
      },
    );
    const missingCitedResult = parseArtifactFiles(missingCitedEvent, {
      kind: "folder",
      label: "missing-citation",
    });
    expect(missingCitedResult.ok).toBe(true);
    expect(
      missingCitedResult.issues.some(
        (issue) => issue.level === "incomplete" && issue.message.includes("evt-999"),
      ),
    ).toBe(true);

    const malformedClaims = mutateRawFile(files, "claims/lost-response--candidate.json", (value) => {
      const doc = value as { claims: unknown[] };
      doc.claims.push({ claim_id: "broken-row", start: "not-int" });
      return doc;
    });
    const malformedResult = parseArtifactFiles(malformedClaims, {
      kind: "folder",
      label: "malformed-claims",
    });
    expect(malformedResult.ok).toBe(true);
    const attemptWithMalformed = malformedResult.run!.attempts.find(
      (entry) => entry.attempt_id === "lost-response--candidate",
    )!;
    expect(attemptWithMalformed.parsedClaims.some((row) => !row.valid)).toBe(true);
    expect(
      malformedResult.issues.some(
        (issue) => issue.level === "incomplete" && /Unparseable claim row/.test(issue.message),
      ),
    ).toBe(true);
  });

  it("handles empty selections and non-JSON selections", async () => {
    const empty = await loadFilesAsRun([]);
    expect(empty.ok).toBe(false);
    expect(empty.issues[0]?.message).toMatch(/No files were selected/);

    const htmlOnly = await loadFilesAsRun([new File(["<html></html>"], "report.html")]);
    expect(htmlOnly.ok).toBe(false);
    expect(htmlOnly.issues[0]?.message).toMatch(/No \.json artifact files/);
  });

  it("loads bundled samples and index through fetch with explicit failures", async () => {
    const indexText = readPublicFile("samples/index.json");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const match = url.match(/samples\/[^/]+\/.*$|samples\/index\.json$/);
      const rel = match ? match[0].replace(/^\/+/, "") : "";
      try {
        const text = readPublicFile(rel);
        return {
          ok: true,
          status: 200,
          text: async () => text,
        } as Response;
      } catch {
        return {
          ok: false,
          status: 404,
          text: async () => "Not found",
        } as Response;
      }
    });

    const index = await loadSampleIndex(fetchMock as unknown as typeof fetch, "./");
    expect(index.ok).toBe(true);
    expect(index.index?.samples).toHaveLength(3);
    expect(indexText).toContain("m3-seeded-regression");

    const sample = index.index!.samples[1]!;
    const loaded = await loadBundledSample(sample, fetchMock as unknown as typeof fetch, "./");
    expect(loaded.ok).toBe(true);
    expect(loaded.run!.attempts).toHaveLength(6);
    expect(loaded.run!.run.source_sha).toBe("sample-m3-seeded-regression");

    const badFetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      text: async () => "boom",
    })) as unknown as typeof fetch;
    const failedIndex = await loadSampleIndex(badFetch, "./");
    expect(failedIndex.ok).toBe(false);
    expect(failedIndex.issues[0]?.level).toBe("invalid");
    expect(failedIndex.issues[0]?.file).toBe("samples/index.json");

    const failedSample = await loadBundledSample(sample, badFetch, "./");
    expect(failedSample.ok).toBe(false);
    expect(failedSample.issues[0]?.file).toBe("run.json");
  });
});
