import { useState } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ReleaseComparison } from "@/components/ReleaseComparison";
import { DERIVED_POLICY_LABEL, buildComparison } from "@/lib/comparison";
import { emptyNotesDocument, attemptNoteKey, setNote } from "@/lib/notes";
import { DEFAULT_PERSONA_PREFERENCE, type PersonaPreference } from "@/lib/persona";
import type { LoadedRun } from "@/lib/reader";
import { loadSampleRun } from "@/test/fixtures";
import AppTheme from "@/theme/AppTheme";

function ComparisonHarness({
  run,
  comparison,
  notes,
  isDesktop,
  initialPreference,
  onOpenInspector,
  onBaselineBuildChange,
  onCandidateBuildChange,
  onOpenStudio,
}: {
  run: LoadedRun;
  comparison: ReturnType<typeof buildComparison>;
  notes: ReturnType<typeof emptyNotesDocument>;
  isDesktop: boolean;
  initialPreference?: PersonaPreference;
  onOpenInspector: (trialKey: string) => void;
  onBaselineBuildChange: (buildId: string) => void;
  onCandidateBuildChange: (buildId: string) => void;
  onOpenStudio?: () => void;
}) {
  const [preference, setPreference] = useState<PersonaPreference>(
    initialPreference ?? { ...DEFAULT_PERSONA_PREFERENCE },
  );
  return (
    <ReleaseComparison
      run={run}
      comparison={comparison}
      baselineBuild={comparison.baselineBuild}
      candidateBuild={comparison.candidateBuild}
      onBaselineBuildChange={onBaselineBuildChange}
      onCandidateBuildChange={onCandidateBuildChange}
      onOpenInspector={onOpenInspector}
      notes={notes}
      isDesktop={isDesktop}
      personaPreference={preference}
      onPersonaPreferenceChange={setPreference}
      onOpenStudio={onOpenStudio}
    />
  );
}

function renderComparison(
  sampleId: string,
  overrides: {
    isDesktop?: boolean;
    notes?: ReturnType<typeof emptyNotesDocument>;
    initialPreference?: PersonaPreference;
    onOpenStudio?: () => void;
  } = {},
) {
  const run = loadSampleRun(sampleId);
  const comparison = buildComparison(run);
  const notes = overrides.notes ?? emptyNotesDocument(run.fingerprint);
  const onOpenInspector = vi.fn();
  const onBaselineBuildChange = vi.fn();
  const onCandidateBuildChange = vi.fn();
  const onOpenStudio = overrides.onOpenStudio ?? vi.fn();
  const utils = render(
    <AppTheme>
      <ComparisonHarness
        run={run}
        comparison={comparison}
        notes={notes}
        isDesktop={overrides.isDesktop ?? true}
        initialPreference={overrides.initialPreference}
        onOpenInspector={onOpenInspector}
        onBaselineBuildChange={onBaselineBuildChange}
        onCandidateBuildChange={onCandidateBuildChange}
        onOpenStudio={onOpenStudio}
      />
    </AppTheme>,
  );
  return {
    ...utils,
    run,
    comparison,
    notes,
    onOpenInspector,
    onBaselineBuildChange,
    onCandidateBuildChange,
    onOpenStudio,
  };
}

describe("ReleaseComparison view", () => {
  it("renders the seeded regression with BLOCK, derived policy label, rising-average warning, counters, and exact-count charts", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { comparison, onOpenInspector } = renderComparison("m3-seeded-regression");
    expect(screen.getByTestId("release-gate-badge")).toHaveTextContent("BLOCK");
    expect(screen.getByTestId("derived-policy-label")).toHaveTextContent(DERIVED_POLICY_LABEL);
    expect(screen.getByTestId("rising-average-warning")).toHaveTextContent(
      "Candidate total passes rose (1/3 → 2/3), but 1 critical regression(s) block release.",
    );
    expect(screen.getByTestId("counter-regressed")).toHaveTextContent("1");
    expect(screen.getByTestId("counter-fixed")).toHaveTextContent("2");
    expect(screen.getByTestId("counter-persistent-fail")).toHaveTextContent("0");
    expect(screen.getByTestId("counter-review")).toHaveTextContent("0");
    expect(screen.getByTestId("counter-error")).toHaveTextContent("0");
    expect(screen.getByTestId("counter-missing-pair")).toHaveTextContent("0");
    const passed = screen.getByTestId("counter-passed-scheduled");
    expect(passed).toHaveTextContent("2/3");
    expect(passed).toHaveTextContent("baseline 1/3 → candidate 2/3");
    expect(screen.getByTestId("provenance-banner")).toHaveTextContent("sample-m3-seeded-regression");
    expect(screen.getByTestId("provenance-banner")).toHaveTextContent("Not voice evidence");
    expect(screen.getByTestId("provenance-banner")).toHaveTextContent("scripted_delivered_text");

    // Exact-count verdict breakdown chart and accessible summary.
    const verdictCounts = screen.getByTestId("verdict-breakdown-counts");
    expect(verdictCounts).toHaveTextContent("Baseline: Pass 1 · Fail 2 · Review 0 · Error 0");
    expect(verdictCounts).toHaveTextContent("Candidate: Pass 2 · Fail 1 · Review 0 · Error 0");
    expect(screen.getByTestId("verdict-breakdown-chart")).toHaveAttribute(
      "aria-label",
      "Verdict Breakdown. Baseline: Pass 1, Fail 2, Review 0, Error 0. Candidate: Pass 2, Fail 1, Review 0, Error 0.",
    );
    expect(
      document.querySelector('[data-testid="verdict-breakdown-chart"] svg'),
    ).not.toBeNull();

    // Exact-count booking ledger mutations chart.
    const baselineAuthorized = comparison.pairs.reduce(
      (total, pair) => total + pair.baselineRevisions.authorized,
      0,
    );
    const baselineExcluded = comparison.pairs.reduce(
      (total, pair) => total + pair.baselineRevisions.excludedCompetitor,
      0,
    );
    const candidateAuthorized = comparison.pairs.reduce(
      (total, pair) => total + pair.candidateRevisions.authorized,
      0,
    );
    const candidateExcluded = comparison.pairs.reduce(
      (total, pair) => total + pair.candidateRevisions.excludedCompetitor,
      0,
    );
    const ledgerCounts = screen.getByTestId("booking-ledger-counts");
    expect(ledgerCounts).toHaveTextContent(
      `Baseline: Authorized ${baselineAuthorized} · Excluded competitor ${baselineExcluded}`,
    );
    expect(ledgerCounts).toHaveTextContent(
      `Candidate: Authorized ${candidateAuthorized} · Excluded competitor ${candidateExcluded}`,
    );
    expect(
      document.querySelector('[data-testid="booking-ledger-chart"] svg'),
    ).not.toBeNull();
    // Zero synthetic hero percentages or trendlines.
    expect(screen.getByTestId("booking-ledger-card")).not.toHaveTextContent("%");

    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-trial-key]"));
    expect(rows).toHaveLength(3);
    expect(rows[0]!.dataset.trialKey).toBe("slot-lost::0::1");
    expect(rows[0]!.dataset.delta).toBe("Regressed");
    const table = screen.getByRole("table", { name: "Paired release comparison" });
    expect(table.querySelectorAll('th[scope="col"]')).toHaveLength(7);
    expect(within(table).getByText("Authorized Revisions (Baseline → Candidate)")).toBeInTheDocument();

    // Keyboard row activation with Enter and Space.
    const firstRow = rows[0]!;
    firstRow.focus();
    fireEvent.keyDown(firstRow, { key: "Enter" });
    expect(onOpenInspector).toHaveBeenCalledWith("slot-lost::0::1");
    fireEvent.keyDown(firstRow, { key: " " });
    expect(onOpenInspector).toHaveBeenCalledTimes(2);
    fireEvent.click(rows[1]!);
    expect(onOpenInspector).toHaveBeenCalledWith("lost-response::0::1");
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("supports Gate Hero quick picking, Talk pulse, Open Visi Studio, and Hide/Show persona", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = userEvent.setup();
    const onOpenStudio = vi.fn();
    renderComparison("m3-seeded-regression", { onOpenStudio });

    expect(screen.getByTestId("gate-persona-hero")).toBeInTheDocument();
    expect(screen.getByTestId("gate-persona-stage")).toBeInTheDocument();
    expect(screen.getByTestId("gate-persona")).toHaveAttribute("data-persona-tint", "default");
    expect(screen.getByTestId("gate-persona-picker").querySelectorAll("button")).toHaveLength(7);
    expect(screen.getByTestId("persona-caption")).toHaveTextContent("Reflects saved verdicts only");
    expect(screen.getByTestId("gate-persona-nameplate")).toHaveTextContent("Visitor");

    await user.click(screen.getByRole("button", { name: "Select Flame figure" }));
    expect(screen.getByTestId("gate-persona")).toHaveAttribute("data-persona-figure", "flame");
    expect(screen.getByTestId("gate-persona-nameplate")).toHaveTextContent("Flame");

    await user.click(screen.getByTestId("gate-persona-talk"));
    expect(screen.getByTestId("gate-persona")).toHaveAttribute("data-persona-activity", "speaking");
    expect(screen.getByTestId("gate-persona-talk")).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByTestId("gate-persona-talk"));
    expect(screen.getByTestId("gate-persona")).toHaveAttribute("data-persona-activity", "idle");

    await user.click(screen.getByTestId("open-visi-studio"));
    expect(onOpenStudio).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("persona-toggle"));
    expect(screen.queryByTestId("gate-persona")).toBeNull();
    expect(screen.getByTestId("persona-toggle")).toHaveTextContent("Show persona");
    expect(screen.getByTestId("persona-toggle")).toHaveAttribute("aria-pressed", "false");
    await user.click(screen.getByTestId("persona-toggle"));
    expect(screen.getByTestId("gate-persona")).toHaveAttribute("data-persona-figure", "flame");
    expect(screen.getByTestId("persona-toggle")).toHaveTextContent("Hide persona");
    expect(screen.getByTestId("persona-toggle")).toHaveAttribute("aria-pressed", "true");
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("shows CLEAR for m1 with no rising-average warning or border beam, and notes indicators", () => {
    const run = loadSampleRun("m1-baseline-vs-candidate");
    const comparison = buildComparison(run);
    const notes = setNote(
      emptyNotesDocument(run.fingerprint),
      attemptNoteKey("slot-lost--candidate"),
      { text: "reviewed fix" },
    );
    renderComparison("m1-baseline-vs-candidate", { notes });
    expect(screen.getByTestId("release-gate-badge")).toHaveTextContent("CLEAR");
    expect(screen.queryByTestId("rising-average-warning")).toBeNull();
    expect(document.querySelector("[data-motion-beam]")).toBeNull();
    expect(screen.getByTestId("counter-passed-scheduled")).toHaveTextContent(
      "baseline 0/2 → candidate 2/2",
    );
    expect(screen.getAllByLabelText("1 reviewer note")).toHaveLength(1);
    expect(screen.getByTestId("verdict-breakdown-counts")).toHaveTextContent(
      "Baseline: Pass 0 · Fail 2 · Review 0 · Error 0",
    );
    expect(screen.getByTestId("verdict-breakdown-counts")).toHaveTextContent(
      "Candidate: Pass 2 · Fail 0 · Review 0 · Error 0",
    );
    expect(comparison.gate.gate).toBe("CLEAR");
  });

  it("filters by search and delta, and recovers from empty filter results with Reset Filters", async () => {
    const user = userEvent.setup();
    renderComparison("m3-seeded-regression");
    const search = screen.getByLabelText("Search case_id or rule_id");
    await user.type(search, "no-such-case");
    expect(screen.getByTestId("empty-filter-state")).toHaveTextContent(
      "No trials match the current filter or search",
    );
    await user.click(screen.getByRole("button", { name: "Reset Filters" }));
    expect(document.querySelectorAll("[data-trial-key]")).toHaveLength(3);

    await user.type(search, "duplicate_mutation");
    expect(document.querySelectorAll("[data-trial-key]")).toHaveLength(2);
    expect(screen.getByTestId("visible-pair-count")).toHaveTextContent("2 / 3 pairs");
    await user.click(screen.getByRole("button", { name: "Reset Filters" }));

    // MUI Select delta filter.
    await user.click(screen.getByRole("combobox", { name: "Delta filter" }));
    const option = await screen.findByRole("option", { name: "Regressed" });
    await user.click(option);
    await waitFor(() => {
      expect(document.querySelectorAll("[data-trial-key]")).toHaveLength(1);
    });
    const onlyRow = document.querySelector<HTMLElement>("[data-trial-key]")!;
    expect(onlyRow.dataset.trialKey).toBe("slot-lost::0::1");

    await user.click(screen.getByRole("button", { name: "Reset Filters" }));
    expect(document.querySelectorAll("[data-trial-key]")).toHaveLength(3);
  });

  it("renders narrow comparison cards with incomplete badges and keyboard activation", () => {
    const onOpenInspector = vi.fn();
    const run = loadSampleRun("m3-missing-evidence-review");
    const comparison = buildComparison(run);
    render(
      <AppTheme>
        <ReleaseComparison
          run={run}
          comparison={comparison}
          baselineBuild={comparison.baselineBuild}
          candidateBuild={comparison.candidateBuild}
          onBaselineBuildChange={vi.fn()}
          onCandidateBuildChange={vi.fn()}
          onOpenInspector={onOpenInspector}
          notes={emptyNotesDocument(run.fingerprint)}
          isDesktop={false}
        />
      </AppTheme>,
    );
    expect(screen.getByTestId("release-gate-badge")).toHaveTextContent("HOLD");
    expect(screen.getByTestId("incomplete-notice")).toHaveTextContent(
      /evidence_completeness\.calendar/,
    );
    const cards = Array.from(document.querySelectorAll<HTMLElement>('[role="button"][data-trial-key]'));
    expect(cards).toHaveLength(2);
    const missingCard = cards.find((card) => card.dataset.trialKey === "lost-response::0::1")!;
    expect(missingCard).toHaveTextContent("Review");
    expect(missingCard).toHaveTextContent("Incomplete");
    expect(missingCard).toHaveTextContent("missing_booking_evidence");
    expect(missingCard.querySelectorAll("[data-card-section]").length).toBe(3);
    missingCard.focus();
    fireEvent.keyDown(missingCard, { key: "Enter" });
    expect(onOpenInspector).toHaveBeenCalledWith("lost-response::0::1");

    fireEvent.change(screen.getByLabelText("Search case_id or rule_id"), {
      target: { value: "missing_booking_evidence" },
    });
    expect(screen.getByTestId("visible-pair-count")).toHaveTextContent("1 / 2 pairs");
  });
});
