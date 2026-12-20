import { useState } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CaseInspector, type CaseInspectorProps } from "@/components/CaseInspector";
import { ConversationLane } from "@/components/EvidenceViews";
import { buildComparison, type PairedTrial } from "@/lib/comparison";
import AppTheme from "@/theme/AppTheme";
import { emptyNotesDocument, type NotesDocument } from "@/lib/notes";
import { parseArtifactFiles, type LoadedAttempt, type LoadedRun } from "@/lib/reader";
import {
  ClaimAuditSchema,
  ClaimRecordSchema,
  parseClaimRow,
  type TraceEvent,
} from "@/lib/schemas";
import {
  loadSampleRawFiles,
  loadSampleRun,
  mutateRawFile,
} from "@/test/fixtures";

function InspectorHarness({
  pair,
  initialNotes,
  variant = "page",
  isDesktop = false,
  onClose = () => {},
}: {
  pair: PairedTrial;
  initialNotes: NotesDocument;
  variant?: "page" | "sheet";
  isDesktop?: boolean;
  onClose?: () => void;
}) {
  const [notes, setNotes] = useState(initialNotes);
  const props: CaseInspectorProps = {
    pair,
    notes,
    onNotesChange: setNotes,
    storageWarning: null,
    variant,
    isDesktop,
    onClose,
  };
  return (
    <AppTheme>
      <CaseInspector {...props} />
    </AppTheme>
  );
}

function seededPair(key: string, sampleId = "m3-seeded-regression") {
  const run = loadSampleRun(sampleId);
  const comparison = buildComparison(run);
  const pair = comparison.pairs.find((entry) => entry.key === key);
  if (!pair) throw new Error(`missing pair ${key}`);
  return { run, pair };
}

describe("CaseInspector synchronized evidence views", () => {
  it("renders verdict/delta badges, completeness bar, code-point spans, and baseline/candidate toggles", async () => {
    const user = userEvent.setup();
    const { run, pair } = seededPair("slot-lost::0::1");
    render(<InspectorHarness pair={pair} initialNotes={emptyNotesDocument(run.fingerprint)} />);

    expect(screen.getByRole("heading", { name: "Case Inspector" })).toBeInTheDocument();
    const inspector = screen.getByTestId("case-inspector");
    expect(inspector).toHaveTextContent("Baseline Pass");
    expect(inspector).toHaveTextContent("Candidate Fail");
    expect(screen.getByTestId("inspector-delta")).toHaveTextContent("Regressed");

    const completeness = screen.getByTestId("completeness-bar");
    expect(completeness).toHaveTextContent("conversation");
    for (const source of ["conversation", "transport", "calendar", "attempt_completed"]) {
      expect(
        completeness
          .querySelector(`[data-completeness-source="${source}"]`)
          ?.getAttribute("data-completeness-state"),
      ).toBe("true");
    }
    expect(screen.queryByTestId("live-runtime-usage")).toBeNull();

    // Candidate delivered text with highlighted claim span from real claims/audit artifacts.
    expect(inspector).toHaveTextContent("You're all set for Friday, January 8 at 10:00.");
    const mark = document.querySelector("mark");
    expect(mark).not.toBeNull();
    expect(mark!.textContent).toContain("Friday");
    expect(mark!.getAttribute("title")).toMatch(/\[\d+, \d+\) code points/);
    expect(screen.getAllByText("Not voice evidence").length).toBeGreaterThan(0);

    // Toggle to baseline and back.
    await user.click(screen.getByRole("button", { name: "Baseline" }));
    expect(screen.getByTestId("case-inspector")).toHaveTextContent(
      "I'm sorry, Friday, January 8 at 10:00 was just taken",
    );
    expect(screen.getByTestId("case-inspector")).not.toHaveTextContent(
      "You're all set for Friday, January 8 at 10:00.",
    );
    await user.click(screen.getByRole("button", { name: "Candidate" }));
    expect(screen.getByTestId("case-inspector")).toHaveTextContent(
      "You're all set for Friday, January 8 at 10:00.",
    );

    // Side-by-side diff shows both sides across lanes and both findings panels.
    await user.click(screen.getByRole("button", { name: "Side-by-side" }));
    const diff = screen.getByTestId("case-inspector");
    expect(diff).toHaveTextContent("You're all set for Friday, January 8 at 10:00.");
    expect(diff).toHaveTextContent("I'm sorry, Friday, January 8 at 10:00 was just taken");
    expect(diff).toHaveTextContent("slot_conflict_handled");
    expect(diff).toHaveTextContent("false_confirmation");
    await user.click(screen.getByRole("tab", { name: "Raw JSON" }));
    expect(diff).toHaveTextContent('"trace_events"');
  });

  it("switches narrow tabs with keyboard and jumps citations to the matching lane row", async () => {
    const user = userEvent.setup();
    const { run, pair } = seededPair("slot-lost::0::1");
    render(<InspectorHarness pair={pair} initialNotes={emptyNotesDocument(run.fingerprint)} />);

    expect(screen.getByRole("tab", { name: "Conversation" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await user.click(screen.getByRole("tab", { name: "Transport" }));
    expect(screen.getAllByText(/request_key: req-0001/).length).toBeGreaterThan(0);

    const transportTab = screen.getByRole("tab", { name: "Transport" });
    transportTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Ledger" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText(/Excluded competitor write · competitor/)).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Findings & Claims" }));
    expect(screen.getByText("false_confirmation")).toBeInTheDocument();
    expect(screen.getByText(/Evaluator findings/)).toBeInTheDocument();

    const citation = screen.getAllByRole("button", { name: "Jump to cited event evt-004" })[0]!;
    await user.click(citation);
    await waitFor(() => {
      expect(screen.getByTestId("citation-jump-status")).toHaveTextContent(
        "Jumped to evt-004 in candidate",
      );
    });
    expect(screen.getByRole("tab", { name: "Ledger" })).toHaveAttribute("aria-selected", "true");
    const row = document.querySelector<HTMLElement>('[data-event-id="evt-004"]');
    expect(row).not.toBeNull();
    expect(row!.dataset.highlighted).toBe("true");
  });

  it("renders unavailable citation fallback and incomplete artifact notices", async () => {
    const user = userEvent.setup();
    const files = mutateRawFile(
      loadSampleRawFiles("m3-seeded-regression"),
      "findings/slot-lost--candidate--seed0-rep1.json",
      (value) => {
        const doc = value as { findings: Array<{ citations: string[] }> };
        doc.findings[0]!.citations.push("evt-999");
        return doc;
      },
    );
    const parsed = parseArtifactFiles(files, { kind: "folder", label: "unavailable-citation" });
    expect(parsed.ok).toBe(true);
    const comparison = buildComparison(parsed.run!);
    const pair = comparison.pairs.find((entry) => entry.key === "slot-lost::0::1")!;
    expect(pair.incomplete).toBe(true);
    render(<InspectorHarness pair={pair} initialNotes={emptyNotesDocument(parsed.run!.fingerprint)} />);

    const inspector = screen.getByTestId("case-inspector");
    expect(inspector).toHaveTextContent("Incomplete evidence or artifacts");
    expect(inspector).toHaveTextContent(/evt-999/);

    await user.click(screen.getByRole("tab", { name: "Findings & Claims" }));
    const unavailable = screen.getAllByRole("button", {
      name: "Cited event evt-999 (event unavailable)",
    })[0]!;
    expect(unavailable).toHaveTextContent("evt-999 (event unavailable)");
    await user.click(unavailable);
    expect(screen.getByTestId("citation-jump-status")).toHaveTextContent(
      "evt-999 (event unavailable)",
    );
  });

  it("explains missing calendar evidence, guides Review hold reasons, and persists notes JSON import/export", async () => {
    const user = userEvent.setup();
    const run = loadSampleRun("m3-missing-evidence-review");
    const comparison = buildComparison(run);
    const pair = comparison.pairs.find((entry) => entry.key === "lost-response::0::1")!;
    render(<InspectorHarness pair={pair} initialNotes={emptyNotesDocument(run.fingerprint)} />);

    const calendar = document.querySelector('[data-completeness-source="calendar"]');
    expect(calendar?.getAttribute("data-completeness-state")).toBe("false");
    expect(screen.getByTestId("case-inspector")).toHaveTextContent(
      "Missing or incomplete evidence prevents clearance",
    );

    await user.click(screen.getByRole("tab", { name: "Ledger" }));
    expect(
      screen.getByText("Terminal snapshot missing — booking outcome unverified."),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Findings & Claims" }));
    expect(screen.getAllByText("missing_booking_evidence").length).toBeGreaterThan(0);
    expect(screen.getAllByText("claim-1").length).toBeGreaterThan(0);

    const holdReason = screen.getByLabelText(/Review hold reason/);
    expect(holdReason).toHaveAttribute("aria-required", "true");
    expect(screen.getByText(/Hold reason is empty/)).toBeInTheDocument();
    const candidateAttempt = pair.candidate!;
    const attemptNote = screen.getByLabelText(/Attempt reviewer note/);
    await user.type(attemptNote, "Missing snapshot blocks clearance");
    await user.type(holdReason, "Awaiting calendar snapshot");

    // Export dialog contains schema v1 JSON with both note fields.
    await user.click(screen.getByRole("button", { name: "Export Notes JSON" }));
    const exportedTextarea = screen.getByLabelText("Exported notes JSON");
    const exportedDoc = JSON.parse((exportedTextarea as HTMLTextAreaElement).value) as {
      schema_version: number;
      run_fingerprint: string;
      notes: Record<string, { text: string; hold_reason?: string }>;
    };
    expect(exportedDoc.schema_version).toBe(1);
    expect(exportedDoc.run_fingerprint).toBe(run.fingerprint);
    const attemptEntry = exportedDoc.notes[`attempt:${candidateAttempt.attempt_id}`]!;
    expect(attemptEntry.text).toBe("Missing snapshot blocks clearance");
    expect(attemptEntry.hold_reason).toBe("Awaiting calendar snapshot");
    await user.click(screen.getByRole("button", { name: /^Close$/ }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // Invalid import is rejected and must not corrupt existing notes.
    await user.click(screen.getByRole("button", { name: "Import Notes JSON" }));
    const importTextarea = screen.getByLabelText("Import notes JSON");
    fireEvent.change(importTextarea, { target: { value: "{not json" } });
    await user.click(screen.getByRole("button", { name: "Apply import" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/Invalid JSON/);
    await user.click(screen.getByRole("button", { name: /^Close$/ }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(screen.getByLabelText(/Attempt reviewer note/)).toHaveValue(
      "Missing snapshot blocks clearance",
    );

    // Valid import replaces notes for matching fingerprint.
    await user.click(screen.getByRole("button", { name: "Import Notes JSON" }));
    const validDoc = {
      schema_version: 1,
      run_fingerprint: run.fingerprint,
      notes: {
        [`attempt:${candidateAttempt.attempt_id}`]: {
          text: "Imported reviewer note",
          updated_at: "2026-12-20T12:00:00.000Z",
        },
      },
    };
    fireEvent.change(screen.getByLabelText("Import notes JSON"), {
      target: { value: JSON.stringify(validDoc) },
    });
    await user.click(screen.getByRole("button", { name: "Apply import" }));
    expect(screen.getByText(/Notes imported successfully/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Close$/ }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(screen.getByLabelText(/Attempt reviewer note/)).toHaveValue(
      "Imported reviewer note",
    );
  });

  it("shows the live runtime and usage strip only for live_text manifests", () => {
    const run = loadSampleRun("m3-missing-evidence-review");
    const baseAttempt = run.attempts.find(
      (attempt) => attempt.attempt_id === "slot-lost--candidate--seed0-rep1",
    )!;
    const liveAttempt: LoadedAttempt = {
      ...baseAttempt,
      manifest: {
        ...baseAttempt.manifest!,
        assistant_mode: "live_text",
        adapter_id: "openai-compat",
        model_id: "provider/model-x",
        prompt_version: "prompt-v1",
        runtime: {
          provider_id: "openrouter",
          elapsed_ms: 1234,
          turns_used: 2,
          max_turns: 4,
          tool_calls_used: 1,
          max_tool_calls: 6,
          error_kind: null,
          error_message: null,
        },
        usage: {
          reported: false,
          reported_turns: 0,
          total_turns: 2,
          prompt_tokens: null,
          completion_tokens: null,
          total_tokens: null,
          source: "unavailable",
        },
      },
    };
    const liveRun: LoadedRun = {
      ...run,
      attempts: run.attempts.map((attempt) =>
        attempt.attempt_id === liveAttempt.attempt_id ? liveAttempt : attempt,
      ),
    };
    const pair = buildComparison(liveRun).pairs.find((entry) => entry.key === "slot-lost::0::1")!;
    render(<InspectorHarness pair={pair} initialNotes={emptyNotesDocument(run.fingerprint)} />);

    const panel = screen.getByTestId("live-runtime-usage");
    expect(panel).toHaveTextContent("provider_id");
    expect(panel).toHaveTextContent("openrouter");
    expect(panel).toHaveTextContent("openai-compat");
    expect(panel).toHaveTextContent("provider/model-x");
    expect(panel).toHaveTextContent("prompt-v1");
    expect(panel).toHaveTextContent("1,234");
    expect(panel).toHaveTextContent("2 / 4");
    expect(panel).toHaveTextContent("1 / 6");
    expect(panel).toHaveTextContent("Not reported");
    expect(panel.querySelector(".tabular-nums")).not.toBeNull();
  });

  it("highlights Unicode code-point claim spans in delivered text without UTF-16 drift", () => {
    const run = loadSampleRun("m3-missing-evidence-review");
    const baseAttempt = run.attempts.find(
      (attempt) => attempt.attempt_id === "slot-lost--candidate--seed0-rep1",
    )!;
    const template = baseAttempt.events.find(
      (event) => event.type === "conversation.assistant_delivered",
    )!;
    const emojiText = "📅 Confirmed for Friday 10:00!";
    const event: TraceEvent = {
      seq: 1,
      event_id: "evt-001",
      source: "conversation",
      type: "conversation.assistant_delivered",
      offset_ms: 0,
      synthetic: true,
      payload: {
        speaker: "assistant",
        text: emojiText,
        evidence_kind: "scripted_delivered_text",
        delivery_channel: "scripted_text",
        is_voice_evidence: false,
      },
    };
    const claimDoc = ClaimRecordSchema.parse({
      schema_version: 1,
      attempt_id: baseAttempt.attempt_id,
      extractor_id: "deterministic-rules",
      extractor_version: "1.0.0",
      claims: [
        {
          claim_id: "claim-1",
          kind: "confirmed_change",
          event_id: "evt-001",
          slot_id: "friday_10",
          start: 16,
          end: 28,
          quote: "Friday 10:00",
        },
      ],
    });
    const auditDoc = ClaimAuditSchema.parse({
      tool: "callbench",
      version: "0.1.0",
      schema_version: 1,
      mode: "audit-claims",
      attempt_id: baseAttempt.attempt_id,
      claim_record_attempt_id: baseAttempt.attempt_id,
      case_id: "slot-lost",
      build_id: "candidate",
      extractor_id: "deterministic-rules",
      extractor_version: "1.0.0",
      verdict: "Match",
      reason: "1 claim(s): 1 Match, 0 Contradiction, 0 Review.",
      results: [
        {
          claim_id: "claim-1",
          kind: "confirmed_change",
          event_id: "evt-001",
          slot_id: "friday_10",
          start: 16,
          end: 28,
          claimed_quote: "Friday 10:00",
          quote: "Friday 10:00",
          origin: "extractor",
          verdict: "Match",
          reason: "Grounded by ledger.",
          citations: ["evt-001"],
        },
      ],
    });
    const emojiAttempt: LoadedAttempt = {
      ...baseAttempt,
      events: [event],
      claims: claimDoc,
      parsedClaims: claimDoc.claims.map((row, index) => parseClaimRow(row, index)),
      audit: auditDoc,
    };
    const { container } = render(
      <AppTheme>
        <ConversationLane attempt={emojiAttempt} highlightKey={null} />
      </AppTheme>,
    );
    const mark = container.querySelector("mark");
    expect(mark).not.toBeNull();
    expect(mark!.textContent).toBe("Friday 10:00");
    expect(mark!.getAttribute("title")).toContain("[16, 28) code points");
    expect(container.textContent).toContain("📅 Confirmed for Friday 10:00!");
    expect(container.querySelector("mark")!.textContent).not.toBe(
      emojiText.slice(16, 28),
    );
    expect(template).toBeTruthy();
  });

  it("never falls back to the opposite build when a candidate citation event is missing", async () => {
    const user = userEvent.setup();
    const files = mutateRawFile(
      loadSampleRawFiles("m3-missing-evidence-review"),
      "findings/lost-response--candidate--seed0-rep1.json",
      (value) => {
        const doc = value as { findings: Array<{ citations: string[] }> };
        doc.findings[0]!.citations.push("evt-003");
        return doc;
      },
    );
    const parsed = parseArtifactFiles(files, { kind: "folder", label: "candidate-missing-citation" });
    expect(parsed.ok).toBe(true);
    const comparison = buildComparison(parsed.run!);
    const pair = comparison.pairs.find((entry) => entry.key === "lost-response::0::1")!;
    // Baseline owns evt-003; the candidate trace does not.
    expect(pair.baseline!.events.some((event) => event.event_id === "evt-003")).toBe(true);
    expect(pair.candidate!.events.some((event) => event.event_id === "evt-003")).toBe(false);
    render(
      <InspectorHarness pair={pair} initialNotes={emptyNotesDocument(parsed.run!.fingerprint)} />,
    );

    await user.click(screen.getByRole("tab", { name: "Findings & Claims" }));
    const citation = screen.getByRole("button", { name: "Cited event evt-003 (event unavailable)" });
    await user.click(citation);
    expect(screen.getByTestId("citation-jump-status")).toHaveTextContent(
      "evt-003 (event unavailable)",
    );
    expect(document.querySelector('[data-event-id="evt-003"][data-highlighted="true"]')).toBeNull();
    expect(screen.queryByText(/Jumped to evt-003 in baseline/)).toBeNull();
  });

  it("keeps the narrow inspector open when Escape closes a nested Dialog", async () => {
    const user = userEvent.setup();
    const { run, pair } = seededPair("slot-lost::0::1");
    const onClose = vi.fn();
    render(
      <InspectorHarness
        pair={pair}
        initialNotes={emptyNotesDocument(run.fingerprint)}
        onClose={onClose}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Export Notes JSON" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("case-inspector")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("calls onClose from narrow Back to comparison and Escape", async () => {
    const user = userEvent.setup();
    const { run, pair } = seededPair("slot-lost::0::1");
    const onClose = vi.fn();
    render(
      <InspectorHarness
        pair={pair}
        initialNotes={emptyNotesDocument(run.fingerprint)}
        onClose={onClose}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Back to comparison" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(within(screen.getByTestId("case-inspector")).getByText("Case Inspector")).toBeInTheDocument();
  });
});
