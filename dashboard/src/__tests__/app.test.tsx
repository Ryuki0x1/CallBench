import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import App from "@/App";
import { createBrowserDemoSession } from "@/lib/browserDemoAgent";
import type { NotesDocument } from "@/lib/notes";
import { loadSampleRawFiles, loadSampleRun } from "@/test/fixtures";
import { installDiskFetchMock } from "@/test/mockFetch";

function asFile(text: string, name: string, webkitRelativePath?: string): File {
  const file = new File([text], name, { type: "application/json" });
  if (webkitRelativePath) {
    Object.defineProperty(file, "webkitRelativePath", {
      value: webkitRelativePath,
      configurable: true,
    });
  }
  return file;
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function folderFiles(sampleId: string): File[] {
  return loadSampleRawFiles(sampleId).map((file) =>
    asFile(file.text, file.path.split("/").pop() ?? file.path, `${sampleId}/${file.path}`),
  );
}

function flatFiles(sampleId: string): File[] {
  return loadSampleRawFiles(sampleId).map((file) =>
    asFile(file.text, file.path.split("/").pop() ?? file.path),
  );
}

async function openLoadDialog(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const menuButton = screen.queryByTestId("menu-button");
  if (menuButton) {
    await user.click(menuButton);
  }
  await user.click(await screen.findByTestId("load-local-run-menu"));
}

function mockDesktopViewport(): void {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string): MediaQueryList =>
      ({
        matches: query.includes("min-width: 900px"),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList,
  });
}

describe("App states, upload flows, and keyboard inspector", () => {
  it("shows loading status and skeleton, then loads the first bundled sample and toggles theme", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    installDiskFetchMock({ delayGate: gate });
    const user = userEvent.setup();
    render(<App />);

    const loading = screen.getByTestId("loading-state");
    expect(loading).toHaveAttribute("role", "status");
    expect(loading).toHaveAttribute("aria-busy", "true");
    expect(loading).toHaveTextContent("Loading sample index…");

    release();
    const gateBadge = await screen.findByTestId("release-gate-badge");
    expect(gateBadge).toHaveTextContent("CLEAR");
    expect(screen.getByTestId("derived-policy-label")).toHaveTextContent(
      "Derived policy view (matches docs/evaluation.md)",
    );
    expect(screen.getByTestId("provenance-banner")).toHaveTextContent(
      "sample-m1-baseline-vs-candidate",
    );
    expect(screen.getByTestId("provenance-banner")).toHaveTextContent("Not voice evidence");
    expect(document.querySelectorAll("[data-trial-key]")).toHaveLength(2);

    const themeToggle = screen.getByTestId("theme-toggle");
    expect(themeToggle).toHaveAttribute("aria-label", "Switch to dark mode");
    expect(document.documentElement.getAttribute("data-mui-color-scheme")).toBe("light");
    await user.click(themeToggle);
    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-mui-color-scheme")).toBe("dark");
    });
    expect(themeToggle).toHaveAttribute("aria-label", "Switch to light mode");
    await user.click(themeToggle);
    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-mui-color-scheme")).toBe("light");
    });
    expect(themeToggle).toHaveAttribute("aria-label", "Switch to dark mode");
  });

  it("opens the inspector with Enter, persists notes in localStorage, restores on reload, and closes with Escape restoring focus", async () => {
    installDiskFetchMock({ firstSampleId: "m3-seeded-regression" });
    const user = userEvent.setup();
    const { unmount } = render(<App />);

    expect(await screen.findByTestId("rising-average-warning")).toHaveTextContent(
      "Candidate total passes rose (1/3 → 2/3), but 1 critical regression(s) block release.",
    );
    expect(screen.getByTestId("release-gate-badge")).toHaveTextContent("BLOCK");

    const row = document.querySelector<HTMLElement>('[data-trial-key="slot-lost::0::1"]');
    expect(row).not.toBeNull();
    row!.focus();
    fireEvent.keyDown(row!, { key: "Enter" });

    const inspector = await screen.findByTestId("case-inspector");
    expect(inspector.dataset.variant).toBe("page");
    expect(screen.getByRole("heading", { name: "Case Inspector" })).toBeInTheDocument();
    const note = screen.getByLabelText(/Attempt reviewer note/);
    await user.type(note, "Reviewer confirms critical regression");

    const run = loadSampleRun("m3-seeded-regression");
    const raw = window.localStorage.getItem(`callbench:notes:v1:${run.fingerprint}`);
    expect(raw).not.toBeNull();
    const stored = JSON.parse(raw!) as NotesDocument;
    expect(stored.schema_version).toBe(1);
    expect(stored.run_fingerprint).toBe(run.fingerprint);
    expect(stored.notes["attempt:slot-lost--candidate--seed0-rep1"]?.text).toBe(
      "Reviewer confirms critical regression",
    );

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("case-inspector")).toBeNull();
    });
    await waitFor(() => {
      const restoredRow = document.querySelector<HTMLElement>(
        '[data-trial-key="slot-lost::0::1"]',
      );
      expect(restoredRow).not.toBeNull();
      expect(restoredRow).toHaveFocus();
    });

    const reusedRow = document.querySelector<HTMLElement>('[data-trial-key="slot-lost::0::1"]')!;
    reusedRow.focus();
    fireEvent.keyDown(reusedRow, { key: "Enter" });
    await screen.findByTestId("case-inspector");
    expect(screen.getByLabelText(/Attempt reviewer note/)).toHaveValue(
      "Reviewer confirms critical regression",
    );

    unmount();
    render(<App />);
    await screen.findByTestId("release-gate-badge");
    const reloadedRow = document.querySelector<HTMLElement>('[data-trial-key="slot-lost::0::1"]')!;
    reloadedRow.focus();
    fireEvent.keyDown(reloadedRow, { key: "Enter" });
    await screen.findByTestId("case-inspector");
    expect(screen.getByLabelText(/Attempt reviewer note/)).toHaveValue(
      "Reviewer confirms critical regression",
    );
  });

  it("loads a local run folder via webkitdirectory and flat multi-file JSON fallback", async () => {
    installDiskFetchMock();
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByTestId("release-gate-badge")).toHaveTextContent("CLEAR");

    await openLoadDialog(user);
    const dialog = await screen.findByRole("dialog");
    expect(screen.getByText("Load local CallBench run")).toBeInTheDocument();
    const folderInput = within(dialog).getByLabelText("Choose run folder") as HTMLInputElement;
    expect(folderInput).toHaveAttribute("webkitdirectory");
    fireEvent.change(folderInput, { target: { files: folderFiles("m3-seeded-regression") } });

    expect(await screen.findByTestId("rising-average-warning")).toHaveTextContent(
      "Candidate total passes rose (1/3 → 2/3)",
    );
    expect(screen.getByTestId("release-gate-badge")).toHaveTextContent("BLOCK");
    expect(screen.getByTestId("provenance-banner")).toHaveTextContent(
      "sample-m3-seeded-regression",
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    await openLoadDialog(user);
    const secondDialog = await screen.findByRole("dialog");
    const filesInput = within(secondDialog).getByLabelText(
      "Choose JSON artifact files",
    ) as HTMLInputElement;
    fireEvent.change(filesInput, { target: { files: flatFiles("m1-baseline-vs-candidate") } });
    await waitFor(() => {
      expect(screen.getByTestId("release-gate-badge")).toHaveTextContent("CLEAR");
    });
    expect(screen.getByTestId("provenance-banner")).toHaveTextContent(
      "sample-m1-baseline-vs-candidate",
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("renders invalid state with exact file/path errors and recovers through the load dialog", async () => {
    installDiskFetchMock({
      firstSampleId: "m1-baseline-vs-candidate",
      replaceRunJson: (_sampleId, real) => ({
        ok: true,
        text: JSON.stringify({ ...real, schema_version: 2 }),
      }),
    });
    const user = userEvent.setup();
    render(<App />);

    const invalid = await screen.findByTestId("invalid-state");
    expect(invalid).toHaveAttribute("role", "alert");
    expect(invalid).toHaveTextContent("Invalid CallBench artifacts");
    expect(invalid).toHaveTextContent("run.json");
    expect(invalid).toHaveTextContent("schema_version");
    const recovery = screen.getByRole("button", { name: "Choose another folder" });
    await user.click(recovery);
    const dialog = await screen.findByRole("dialog");
    const filesInput = within(dialog).getByLabelText(
      "Choose JSON artifact files",
    ) as HTMLInputElement;
    fireEvent.change(filesInput, {
      target: { files: [new File(["{not valid json"], "run.json", { type: "application/json" })] },
    });
    await waitFor(() => {
      expect(screen.getByTestId("invalid-state")).toHaveTextContent("Invalid JSON");
    });
    expect(screen.getByTestId("invalid-state")).toHaveTextContent("run.json");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(screen.getByRole("button", { name: "Choose another folder" })).toBeInTheDocument();
  });

  it("renders the clean empty state when no bundled samples are available", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("index.json")) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({ schema_version: 1, samples: [] }),
          } as Response;
        }
        return { ok: false, status: 404, text: async () => "Not found" } as Response;
      }),
    );
    render(<App />);
    const empty = await screen.findByTestId("empty-state");
    expect(empty).toHaveTextContent("No run loaded");
    expect(within(empty).getByRole("button", { name: "Load Local Run" })).toBeInTheDocument();
  });

  it("rejects Browser Demo Mode simulation JSON imported alongside genuine run.json and findings files", async () => {
    installDiskFetchMock();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByTestId("release-gate-badge");

    const demoSession = createBrowserDemoSession({
      scenario: "slot-lost",
      agent_mode: "builtin-honest",
    });
    demoSession.sendMessage("Move me to Friday at 10.");
    const demoText = JSON.stringify(demoSession.toTraceDocument(), null, 2);
    const genuine = loadSampleRawFiles("m3-seeded-regression").filter(
      (file) => file.path === "run.json" || file.path.startsWith("findings/"),
    );
    const files = [
      ...genuine.map((file) =>
        asFile(file.text, file.path.split("/").pop() ?? file.path, `mixed/${file.path}`),
      ),
      asFile(demoText, "demo-trace.json", "mixed/demo-trace.json"),
    ];

    await openLoadDialog(user);
    const dialog = await screen.findByRole("dialog");
    const filesInput = within(dialog).getByLabelText(
      "Choose JSON artifact files",
    ) as HTMLInputElement;
    fireEvent.change(filesInput, { target: { files } });
    const invalid = await screen.findByTestId("invalid-state");
    expect(invalid).toHaveAttribute("role", "alert");
    expect(invalid).toHaveTextContent("Browser Demo Mode simulation JSON");
    expect(invalid).toHaveTextContent("demo-trace.json");
    expect(screen.queryByTestId("release-gate-badge")).toBeNull();
  });

  it("rejects a simulation-marked live bundle before parseArtifactFiles in handleLoadLiveRunBundle", async () => {
    mockDesktopViewport();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = installDiskFetchMock({ firstSampleId: "m1-baseline-vs-candidate" });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByTestId("release-gate-badge");

    const demoTurnSession = createBrowserDemoSession({
      scenario: "slot-lost",
      agent_mode: "builtin-honest",
    });
    const turn = JSON.parse(
      JSON.stringify(demoTurnSession.sendMessage("Move me to Friday at 10.")),
    ) as Record<string, unknown>;
    const snapshot = JSON.parse(JSON.stringify(demoTurnSession.toSnapshot())) as Record<
      string,
      unknown
    >;
    const finishSnapshot = { ...snapshot, finished: true, closed: true };
    const demoTraceSession = createBrowserDemoSession({
      scenario: "slot-lost",
      agent_mode: "builtin-honest",
    });
    demoTraceSession.sendMessage("Move me to Friday at 10.");
    const bundle = [
      ...loadSampleRawFiles("m1-baseline-vs-candidate")
        .filter((file) => file.path === "run.json" || file.path.startsWith("findings/"))
        .map((file) => ({ path: file.path, content: JSON.parse(file.text) as unknown })),
      {
        path: "traces/slot-lost--candidate--seed0-rep1.json",
        content: demoTraceSession.toTraceDocument(),
      },
    ];
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/v1/health")) {
        return jsonResponse(200, {
          ok: true,
          tool: "callbench",
          version: "0.1.0",
          loopback_only: true,
          active_sessions: 0,
          approved_custom_endpoints: [],
          capabilities: { interactive: true, live_suite: true, providers_count: 15 },
        });
      }
      if (url.endsWith("/api/v1/sessions") && method === "POST") {
        return jsonResponse(201, { ...snapshot, session_id: "s-app" });
      }
      if (url.includes("/api/v1/sessions/s-app/message") && method === "POST") {
        return jsonResponse(200, { ...turn, session_id: "s-app" });
      }
      if (url.includes("/api/v1/sessions/s-app/finish") && method === "POST") {
        return jsonResponse(200, { snapshot: finishSnapshot, artifact_bundle: bundle });
      }
      if (url.includes("/api/v1/sessions/s-app") && method === "DELETE") {
        return jsonResponse(200, { ok: true, session_id: "s-app" });
      }
      return jsonResponse(404, { error: "not found", code: "not_found", error_kind: "not_found" });
    });

    await user.click(
      within(screen.getByTestId("side-menu-drawer")).getByRole("button", {
        name: "Live Agent Test",
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("engine-status")).toHaveTextContent(
        "Local Python Engine Connected",
      );
    });
    await user.click(screen.getByTestId("quick-prompt-2"));
    await waitFor(() => {
      expect(screen.getByTestId("open-session-in-comparison")).toBeEnabled();
    });
    await user.click(screen.getByTestId("open-session-in-comparison"));
    const invalid = await screen.findByTestId("invalid-state");
    expect(invalid).toHaveTextContent("Browser Demo Mode simulation JSON");
    expect(invalid).toHaveTextContent("traces/slot-lost--candidate--seed0-rep1.json");
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("navigates to Agent Persona Lab via Open Visi Studio and back to Release Comparison", async () => {
    mockDesktopViewport();
    installDiskFetchMock({ firstSampleId: "m1-baseline-vs-candidate" });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByTestId("release-gate-badge")).toHaveTextContent("CLEAR");
    await user.click(screen.getByTestId("open-visi-studio"));
    expect(screen.getByTestId("visi-persona-studio")).toBeInTheDocument();
    expect(screen.getByTestId("app-header")).toHaveTextContent("Agent Persona Lab");
    expect(screen.getByTestId("studio-persona")).toHaveAttribute("data-persona-feeling", "warm");

    await user.click(
      within(screen.getByTestId("side-menu-drawer")).getByRole("button", {
        name: "Release Comparison",
      }),
    );
    expect(screen.getByTestId("gate-persona-hero")).toBeInTheDocument();
    expect(screen.getByTestId("app-header")).toHaveTextContent("Release Comparison");
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("renders desktop Case Inspector inside a MUI right Drawer with three side-by-side lanes and Escape dismissal", async () => {
    mockDesktopViewport();
    installDiskFetchMock({ firstSampleId: "m3-seeded-regression" });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByTestId("comparison-table-card")).toBeInTheDocument();
    expect(screen.getByTestId("side-menu")).toBeInTheDocument();
    expect(screen.getByTestId("app-header")).toHaveTextContent("Release Comparison");
    const row = document.querySelector<HTMLElement>('[data-trial-key="slot-lost::0::1"]');
    expect(row?.tagName).toBe("TR");
    await user.click(row!);

    const sheet = await screen.findByTestId("inspector-sheet");
    expect(sheet).toBeInTheDocument();
    expect(screen.getByTestId("case-inspector").dataset.variant).toBe("sheet");
    expect(screen.getByTestId("timeline-lanes")).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Conversation / Delivered Phrase" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Transport Events" })).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Authoritative Booking Ledger" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Findings & Claims" }));
    expect(screen.getAllByText("false_confirmation").length).toBeGreaterThan(0);

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByTestId("inspector-sheet")).toBeNull();
    });
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
  });
});
