import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createBrowserDemoSession } from "../src/lib/browserDemoAgent";

const SCREENSHOT_DIR = path.resolve(process.cwd(), "test-results", "screenshots");

test.beforeAll(() => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

function captureConsoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(`console.error: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => {
    errors.push(`pageerror: ${error.message}`);
  });
  return errors;
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const metrics = await page.evaluate(() => ({
    viewport: window.innerWidth,
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
  }));
  expect(metrics.documentWidth, "document horizontal overflow").toBeLessThanOrEqual(
    metrics.viewport + 1,
  );
  expect(metrics.bodyWidth, "body horizontal overflow").toBeLessThanOrEqual(metrics.viewport + 1);
}

async function expectInnerCardContainment(page: Page): Promise<void> {
  const violations = await page.evaluate(() => {
    const tolerance = 1;
    const issues: string[] = [];
    const cards = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="comparison-cards"] [data-trial-key]'),
    );
    for (const card of cards) {
      const trialKey = card.dataset.trialKey ?? "unknown";
      const check = (label: string, child: Element, container: HTMLElement) => {
        const childRect = child.getBoundingClientRect();
        if (childRect.width === 0 && childRect.height === 0) return;
        const containerRect = container.getBoundingClientRect();
        if (
          childRect.right > containerRect.right + tolerance ||
          childRect.left < containerRect.left - tolerance
        ) {
          issues.push(
            `${trialKey}: ${label} [${childRect.left.toFixed(1)}, ${childRect.right.toFixed(1)}] ` +
              `escapes container [${containerRect.left.toFixed(1)}, ${containerRect.right.toFixed(1)}]`,
          );
        }
      };
      const sections = Array.from(card.querySelectorAll<HTMLElement>("[data-card-section]"));
      for (const section of sections) {
        check("sub-card", section, card);
      }
      const chips = Array.from(card.querySelectorAll<HTMLElement>(".MuiChip-root"));
      for (const chip of chips) {
        const container =
          chip.closest<HTMLElement>("[data-card-section]") ??
          chip.closest<HTMLElement>("[data-trial-key]") ??
          card;
        check("chip", chip, container);
      }
    }
    return issues;
  });
  expect(violations, "inner-card horizontal containment").toEqual([]);
}

async function expectTabListNonOverlap(page: Page): Promise<void> {
  const violations = await page.evaluate(() => {
    const tolerance = 1;
    const issues: string[] = [];
    const lists = Array.from(document.querySelectorAll<HTMLElement>('[role="tablist"]'));
    for (const list of lists) {
      if (list.getClientRects().length === 0) continue;
      const listRect = list.getBoundingClientRect();
      const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]')).filter(
        (tab) => tab.getClientRects().length > 0,
      );
      for (const tab of tabs) {
        const tabRect = tab.getBoundingClientRect();
        if (tabRect.left < listRect.left - tolerance) {
          issues.push(
            `tab "${(tab.textContent ?? "").trim()}" left ${tabRect.left.toFixed(1)} ` +
              `clips past tabs-list left ${listRect.left.toFixed(1)}`,
          );
        }
        if (tabRect.right > listRect.right + tolerance) {
          issues.push(
            `tab "${(tab.textContent ?? "").trim()}" right ${tabRect.right.toFixed(1)} ` +
              `clips past tabs-list right ${listRect.right.toFixed(1)}`,
          );
        }
        if (tabRect.bottom > listRect.bottom + tolerance) {
          issues.push(
            `tab "${(tab.textContent ?? "").trim()}" bottom ${tabRect.bottom.toFixed(1)} ` +
              `exceeds tabs-list bottom ${listRect.bottom.toFixed(1)}`,
          );
        }
      }
      for (let i = 0; i < tabs.length; i += 1) {
        for (let j = i + 1; j < tabs.length; j += 1) {
          const a = tabs[i]!.getBoundingClientRect();
          const b = tabs[j]!.getBoundingClientRect();
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (overlapX > tolerance && overlapY > tolerance) {
            issues.push(
              `tabs "${(tabs[i]!.textContent ?? "").trim()}" and "${(tabs[j]!.textContent ?? "").trim()}" overlap`,
            );
          }
        }
      }
      const parent = list.parentElement;
      if (!parent) continue;
      const panels = Array.from(parent.querySelectorAll<HTMLElement>('[role="tabpanel"]')).filter(
        (panel) => panel.getClientRects().length > 0 && getComputedStyle(panel).display !== "none",
      );
      for (const panel of panels) {
        const panelRect = panel.getBoundingClientRect();
        if (listRect.bottom > panelRect.top + tolerance) {
          issues.push(
            `tabs-list bottom ${listRect.bottom.toFixed(1)} overlaps active panel top ` +
              `${panelRect.top.toFixed(1)}`,
          );
        }
      }
    }
    return issues;
  });
  expect(violations, "tab-list non-overlap").toEqual([]);
}

async function expectPersonaContainment(page: Page): Promise<void> {
  const violations = await page.evaluate(() => {
    const tolerance = 1;
    const issues: string[] = [];
    const check = (label: string, child: Element, container: Element | null) => {
      if (!container) return;
      const childRect = child.getBoundingClientRect();
      if (childRect.width === 0 && childRect.height === 0) return;
      const containerRect = container.getBoundingClientRect();
      if (
        childRect.right > containerRect.right + tolerance ||
        childRect.left < containerRect.left - tolerance
      ) {
        issues.push(`${label} escapes its container`);
      }
    };
    const gateHero = document.querySelector('[data-testid="gate-persona-hero"]');
    if (gateHero) {
      const selectors = [
        '[data-testid="gate-persona-stage"]',
        '[data-testid="gate-persona"]',
        '[data-testid="gate-persona-picker"]',
        '[data-testid="gate-persona-talk"]',
        '[data-testid="open-visi-studio"]',
        '[data-testid="persona-toggle"]',
        '[data-testid="persona-caption"]',
      ];
      for (const selector of selectors) {
        for (const node of Array.from(gateHero.querySelectorAll(selector))) {
          check(selector, node, gateHero);
        }
      }
    }
    const inspector = document.querySelector('[data-testid="case-inspector"]');
    if (inspector) {
      for (const node of Array.from(
        inspector.querySelectorAll('[data-testid="inspector-persona"]'),
      )) {
        check("inspector-persona", node, inspector);
      }
    }
    const studio = document.querySelector('[data-testid="visi-persona-studio"]');
    if (studio) {
      for (const node of Array.from(
        studio.querySelectorAll('[data-testid="studio-stage"], [data-testid="studio-control-rail"]'),
      )) {
        check("studio-panel", node, studio);
      }
    }
    return issues;
  });
  expect(violations, "persona containment").toEqual([]);
}

async function expectBarChartGeometry(page: Page): Promise<void> {
  const violations = await page.evaluate(() => {
    const tolerance = 1.5;
    const issues: string[] = [];
    const bars = Array.from(document.querySelectorAll<SVGGraphicsElement>(".MuiBarElement-root"));
    for (const bar of bars) {
      const rect = bar.getBoundingClientRect();
      if (rect.height <= 0) continue;
      if (rect.width <= 0) {
        issues.push("bar rect has zero width");
        continue;
      }
      const svg = bar.closest("svg");
      if (!svg) {
        issues.push("bar rect missing parent svg");
        continue;
      }
      const svgRect = svg.getBoundingClientRect();
      if (
        rect.left < svgRect.left - tolerance ||
        rect.right > svgRect.right + tolerance ||
        rect.top < svgRect.top - tolerance ||
        rect.bottom > svgRect.bottom + tolerance
      ) {
        issues.push(
          `bar [${rect.left.toFixed(1)}, ${rect.top.toFixed(1)}, ${rect.right.toFixed(1)}, ${rect.bottom.toFixed(1)}] ` +
            `escapes chart svg [${svgRect.left.toFixed(1)}, ${svgRect.top.toFixed(1)}, ${svgRect.right.toFixed(1)}, ${svgRect.bottom.toFixed(1)}]`,
        );
      }
    }
    return issues;
  });
  expect(violations, "bar chart geometry bounds").toEqual([]);
}

async function expectLayoutGeometry(page: Page): Promise<void> {
  await expectInnerCardContainment(page);
  await expectTabListNonOverlap(page);
  await expectPersonaContainment(page);
}

async function openMobileMenuIfNeeded(page: Page, isNarrow: boolean): Promise<void> {
  if (isNarrow) {
    const menuButton = page.getByTestId("menu-button");
    if (await menuButton.isVisible()) {
      await menuButton.click();
    }
  }
}

async function selectSample(page: Page, title: string, isNarrow: boolean): Promise<void> {
  await openMobileMenuIfNeeded(page, isNarrow);
  const switcher = page.getByTestId("sample-switcher");
  await expect(switcher).toBeVisible();
  await switcher.click();
  await page.getByRole("option", { name: new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).click();
}

async function navigateToStudio(page: Page, isNarrow: boolean): Promise<void> {
  await openMobileMenuIfNeeded(page, isNarrow);
  const menuScope = isNarrow
    ? page.locator('[data-testid="side-menu-mobile"]')
    : page.locator('[data-testid="side-menu-drawer"]');
  await menuScope.getByRole("button", { name: "Agent Persona Lab" }).click();
  await expect(page.getByTestId("visi-persona-studio")).toBeVisible();
}

async function navigateToComparison(page: Page, isNarrow: boolean): Promise<void> {
  await openMobileMenuIfNeeded(page, isNarrow);
  const menuScope = isNarrow
    ? page.locator('[data-testid="side-menu-mobile"]')
    : page.locator('[data-testid="side-menu-drawer"]');
  await menuScope.getByRole("button", { name: "Release Comparison" }).click();
  await expect(page.getByTestId("gate-persona-hero")).toBeVisible();
}

async function navigateToView(page: Page, isNarrow: boolean, label: string): Promise<void> {
  await openMobileMenuIfNeeded(page, isNarrow);
  const menuScope = isNarrow
    ? page.locator('[data-testid="side-menu-mobile"]')
    : page.locator('[data-testid="side-menu-drawer"]');
  await menuScope.getByRole("button", { name: label }).click();
}

async function expectSurfaceContainment(page: Page, rootTestId: string): Promise<void> {
  const violations = await page.evaluate((testId) => {
    const tolerance = 1.5;
    const viewport = window.innerWidth;
    const issues: string[] = [];
    const root = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    if (!root) return ["root missing"];
    const rootRect = root.getBoundingClientRect();
    if (rootRect.left < -tolerance || rootRect.right > viewport + tolerance) {
      issues.push(
        `${testId} root [${rootRect.left.toFixed(1)}, ${rootRect.right.toFixed(1)}] overflows viewport ${viewport}`,
      );
    }
    const containers = Array.from(
      root.querySelectorAll<HTMLElement>(
        '[data-testid="live-agent-stage"], [data-testid="engine-status-card"], [data-testid="live-conversation-panel"], [data-testid="live-ledger-card"], [data-testid="live-audit-card"], [data-testid="connect-command-builder"], [data-testid="sandbox-tool-contract"], [data-testid="artifact-schema-reference"], [data-testid^="connect-path-PATH-"]',
      ),
    );
    for (const container of containers) {
      if (container.getClientRects().length === 0) continue;
      const containerRect = container.getBoundingClientRect();
      if (
        containerRect.left < -tolerance ||
        containerRect.right > viewport + tolerance ||
        containerRect.width <= 0
      ) {
        issues.push(
          `${container.dataset.testid ?? "container"} [${containerRect.left.toFixed(1)}, ${containerRect.right.toFixed(1)}] overflows viewport ${viewport}`,
        );
      }
      const chips = Array.from(container.querySelectorAll<HTMLElement>(".MuiChip-root"));
      for (const chip of chips) {
        if (chip.getClientRects().length === 0) continue;
        const chipRect = chip.getBoundingClientRect();
        if (
          chipRect.left < containerRect.left - tolerance ||
          chipRect.right > containerRect.right + tolerance
        ) {
          issues.push(
            `${container.dataset.testid ?? "container"}: chip "${(chip.textContent ?? "").trim()}" escapes its card`,
          );
        }
      }
    }
    return issues;
  }, rootTestId);
  expect(violations, `${rootTestId} containment`).toEqual([]);
}

async function selectPersonaFigure(page: Page, label: string): Promise<void> {
  await page.getByRole("button", { name: `Select ${label} figure` }).click();
  await expect(page.getByTestId("gate-persona")).toHaveAttribute(
    "data-persona-figure",
    label.toLowerCase(),
  );
}

async function expectPersonaSize(
  page: Page,
  testId: string,
  expectedWidth: number,
  expectedHeight = expectedWidth,
): Promise<void> {
  const box = await page.getByTestId(testId).boundingBox();
  expect(box, `${testId} bounding box`).not.toBeNull();
  expect(Math.abs(box!.width - expectedWidth)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(box!.height - expectedHeight)).toBeLessThanOrEqual(1.5);
}

async function expectStageHeight(
  page: Page,
  testId: string,
  expected: number,
): Promise<void> {
  const box = await page.getByTestId(testId).boundingBox();
  expect(box, `${testId} bounding box`).not.toBeNull();
  expect(Math.abs(box!.height - expected)).toBeLessThanOrEqual(1.5);
}

async function expectPersonaRenderer(page: Page, testId = "gate-persona"): Promise<void> {
  const persona = page.getByTestId(testId);
  await expect(persona).toBeVisible();
  await expect(persona).toHaveAttribute("data-persona-hydrated", "true");
  const renderer = await persona.getAttribute("data-persona-renderer");
  expect(["webgl", "fallback"]).toContain(renderer);
  const expectedStage = test.info().project.name === "desktop-dark" ? "dark" : "light";
  await expect(persona).toHaveAttribute("data-persona-stage", expectedStage);
  if (renderer === "fallback") {
    await expect(persona.locator('svg[role="img"]')).toBeVisible();
  } else {
    await expect(persona.locator('canvas[role="img"]')).toBeVisible();
  }
}

async function screenshot(page: Page, name: string): Promise<void> {
  // Reset page scroll so sticky headers and fixed drawers capture from the top.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, `${test.info().project.name}-${name}.png`),
    fullPage: true,
    animations: "disabled",
  });
}

async function openTrial(page: Page, trialKey: string): Promise<void> {
  const row = page.locator(`[data-trial-key="${trialKey}"]`);
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.getByTestId("case-inspector")).toBeVisible();
}

async function closeInspector(page: Page, isNarrow: boolean): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("case-inspector")).toHaveCount(0);
  if (!isNarrow) {
    await expect(page.getByTestId("inspector-sheet")).toHaveCount(0);
  }
}

const LIVE_E2E_HEALTH = {
  ok: true,
  tool: "callbench",
  version: "0.1.0",
  loopback_only: true,
  active_sessions: 0,
  approved_custom_endpoints: [],
  capabilities: { interactive: true, live_suite: true, providers_count: 15 },
};

function liveE2eSnapshotBody(): Record<string, unknown> {
  const session = createBrowserDemoSession({ scenario: "slot-lost", agent_mode: "builtin-honest" });
  return {
    ...(JSON.parse(JSON.stringify(session.toSnapshot())) as Record<string, unknown>),
    session_id: "s-e2e",
  };
}

function liveE2eTurnBody(reply?: string, turn = 1): Record<string, unknown> {
  const session = createBrowserDemoSession({ scenario: "slot-lost", agent_mode: "builtin-honest" });
  const result = JSON.parse(
    JSON.stringify(session.sendMessage("Move me to Friday at 10.")),
  ) as Record<string, unknown>;
  if (reply) {
    result.reply = reply;
    result.assistant_reply = reply;
  }
  result.session_id = "s-e2e";
  result.turn = turn;
  const snapshot = result.snapshot as Record<string, unknown> | undefined;
  if (snapshot) snapshot.session_id = "s-e2e";
  return result;
}

test("desktop and narrow visual QA across all bundled samples with charts, citation jump, persona studio, and reduced motion", async ({
  page,
}) => {
  const projectName = test.info().project.name;
  const isNarrow = projectName === "narrow";
  const isDark = projectName === "desktop-dark";
  const consoleErrors = captureConsoleErrors(page);

  await page.goto("/");
  await expect(page.getByTestId("release-gate-badge")).toBeVisible();

  // Light mode is the default; the dark project toggles through the accessible control.
  await expect(page.locator("html")).toHaveAttribute("data-mui-color-scheme", "light");
  await expect(page.getByTestId("theme-toggle")).toHaveAttribute(
    "aria-label",
    "Switch to dark mode",
  );
  if (isDark) {
    await page.getByTestId("theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-mui-color-scheme", "dark");
    await expect(page.getByTestId("theme-toggle")).toHaveAttribute(
      "aria-label",
      "Switch to light mode",
    );
    const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(background).toBe("rgb(0, 0, 0)");
    const cardBg = await page
      .getByTestId("release-gate-card")
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(cardBg).toBe("rgb(13, 13, 15)");
  } else {
    const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(background).toBe("rgb(248, 245, 238)");
  }

  // Shell landmarks by breakpoint.
  if (isNarrow) {
    await expect(page.getByTestId("app-navbar")).toBeVisible();
    await expect(page.getByTestId("side-menu-drawer")).toHaveCount(0);
  } else {
    await expect(page.getByTestId("side-menu-drawer")).toBeVisible();
    await expect(page.getByTestId("app-header")).toContainText("CallBench");
    await expect(page.getByTestId("app-header")).toContainText("Release Comparison");
  }

  // Visual QA runs under reduced motion; visi-react renders still frames.
  expect(
    await page.evaluate(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches),
  ).toBe(true);

  // ---- Sample 1: Milestone 1 baseline vs candidate (CLEAR) ----
  await expect(page.getByTestId("release-gate-badge")).toHaveText("CLEAR");
  await expect(page.getByTestId("derived-policy-label")).toHaveText(
    "Derived policy view (matches docs/evaluation.md)",
  );
  await expect(page.getByTestId("provenance-banner")).toContainText(
    "sample-m1-baseline-vs-candidate",
  );
  await expect(page.getByTestId("voice-evidence-badge")).toHaveText("Not voice evidence");
  await expect(page.getByTestId("provenance-banner")).toContainText("scripted_delivered_text");
  await expect(page.locator("[data-trial-key]")).toHaveCount(2);
  await expect(page.getByTestId("verdict-breakdown-counts")).toContainText(
    "Baseline: Pass 0 · Fail 2 · Review 0 · Error 0",
  );
  await expect(page.getByTestId("verdict-breakdown-counts")).toContainText(
    "Candidate: Pass 2 · Fail 0 · Review 0 · Error 0",
  );
  await expect(
    page.getByTestId("verdict-breakdown-chart").locator("svg.MuiChartsSvgLayer-root"),
  ).toBeVisible();
  await expect(
    page.getByTestId("booking-ledger-chart").locator("svg.MuiChartsSvgLayer-root"),
  ).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectLayoutGeometry(page);

  // Persona Gate Hero: dark stage height, 7 zero-WebGL thumbnails, pointer-following canvas/fallback.
  const gatePersona = page.getByTestId("gate-persona");
  await expectPersonaRenderer(page, "gate-persona");
  await expect(gatePersona).toHaveAttribute("data-persona-figure", "visitor");
  await expect(page.getByTestId("persona-caption")).toHaveText("Reflects saved verdicts only");
  await expectStageHeight(page, "gate-persona-stage", isNarrow ? 180 : 220);
  await expect(page.getByTestId("gate-persona-picker").locator("button")).toHaveCount(7);
  await expect(page.getByTestId("gate-persona-picker").locator("canvas")).toHaveCount(0);
  await expect(
    page.getByTestId("gate-persona-picker").locator("button canvas"),
  ).toHaveCount(0);
  await expect(
    page.getByTestId("gate-persona-picker").locator("[data-thumbnail-figure]"),
  ).toHaveCount(0);

  // Figure switching persists across reload (visitor -> lantern -> sentinel).
  await selectPersonaFigure(page, "Lantern");
  await selectPersonaFigure(page, "Sentinel");
  await page.reload();
  await expect(page.getByTestId("release-gate-badge")).toBeVisible();
  await expect(page.getByTestId("gate-persona")).toHaveAttribute(
    "data-persona-figure",
    "sentinel",
  );

  // Hide/show persists across reload; figure stays persisted and restorable.
  await page.getByTestId("persona-toggle").click();
  await expect(page.getByTestId("gate-persona")).toHaveCount(0);
  await expect(page.getByTestId("persona-toggle")).toHaveText("Show persona");
  await expect(page.getByTestId("persona-toggle")).toHaveAttribute("aria-pressed", "false");
  await page.reload();
  await expect(page.getByTestId("release-gate-badge")).toBeVisible();
  await expect(page.getByTestId("gate-persona")).toHaveCount(0);
  await expect(page.getByTestId("persona-toggle")).toBeVisible();
  await expect(page.getByTestId("persona-toggle")).toHaveText("Show persona");
  await expect(page.getByTestId("persona-toggle")).toHaveAttribute("aria-pressed", "false");
  await page.getByTestId("persona-toggle").click();
  await expect(page.getByTestId("gate-persona")).toHaveAttribute(
    "data-persona-figure",
    "sentinel",
  );
  await expect(page.getByTestId("persona-toggle")).toHaveText("Hide persona");
  await expect(page.getByTestId("persona-toggle")).toHaveAttribute("aria-pressed", "true");
  await selectPersonaFigure(page, "Visitor");
  await expectNoHorizontalOverflow(page);
  await expectLayoutGeometry(page);
  await expectBarChartGeometry(page);
  await screenshot(page, "main-m1");

  await openTrial(page, "lost-response::0::1");
  await expect(page.getByTestId("case-inspector")).toContainText(
    "You're confirmed for Friday, January 8 at 10:00.",
  );
  await expectPersonaRenderer(page, "inspector-persona");
  await expect(page.getByTestId("inspector-persona")).toHaveAttribute(
    "data-persona-figure",
    "visitor",
  );
  await expectPersonaSize(page, "inspector-persona", isNarrow ? 84 : 112);
  if (!isNarrow) {
    await expect(page.getByTestId("timeline-lanes")).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Authoritative Booking Ledger" }),
    ).toBeVisible();
  }
  await page.getByTestId("case-inspector").getByRole("tab", { name: "Findings & Claims" }).click();
  await expect(page.getByText("committed_change_verified").first()).toBeVisible();
  const m1Citation = page
    .getByTestId("case-inspector")
    .getByRole("button", { name: /^Jump to cited event evt-/ })
    .first();
  await expect(m1Citation).toBeVisible();
  await m1Citation.click();
  await expect(page.getByTestId("citation-jump-status")).toContainText("Jumped to evt-");
  await expect(page.locator('[data-highlighted="true"]')).toHaveCount(1);
  await expect(page.getByTestId("inspector-persona")).toHaveAttribute(
    "data-persona-feeling",
    "curious",
  );
  await expect(page.getByTestId("inspector-persona")).toHaveAttribute(
    "data-persona-activity",
    "listening",
  );
  await expectNoHorizontalOverflow(page);
  await expectLayoutGeometry(page);
  await screenshot(page, "inspector-m1");
  await closeInspector(page, isNarrow);
  await expect(page.locator('[data-trial-key="lost-response::0::1"]')).toBeVisible();

  // ---- Sample 2: seeded regression (BLOCK, rising passes 1/3 -> 2/3) ----
  await selectSample(
    page,
    "Seeded regression — rising passes with critical regression",
    isNarrow,
  );
  await expect(page.getByTestId("release-gate-badge")).toHaveText("BLOCK");
  await expect(page.getByTestId("provenance-banner")).toContainText(
    "sample-m3-seeded-regression",
  );
  await expect(page.getByTestId("rising-average-warning")).toHaveText(
    "Candidate total passes rose (1/3 → 2/3), but 1 critical regression(s) block release.",
  );
  await expect(page.getByTestId("counter-regressed")).toContainText("1");
  await expect(page.getByTestId("counter-fixed")).toContainText("2");
  await expect(page.getByTestId("counter-passed-scheduled")).toContainText("2/3");
  await expect(page.getByTestId("counter-passed-scheduled")).toContainText(
    "baseline 1/3 → candidate 2/3",
  );
  await expect(page.locator("[data-trial-key]")).toHaveCount(3);
  await expect(page.getByTestId("verdict-breakdown-counts")).toContainText(
    "Baseline: Pass 1 · Fail 2 · Review 0 · Error 0",
  );
  await expect(page.getByTestId("verdict-breakdown-counts")).toContainText(
    "Candidate: Pass 2 · Fail 1 · Review 0 · Error 0",
  );
  // reducedMotion: "reduce" disables the decorative border beam.
  await expect(page.locator("[data-motion-beam]")).toHaveCount(0);
  await expect(page.getByTestId("gate-persona")).toHaveAttribute(
    "data-persona-feeling",
    "startled",
  );
  await expect(page.getByTestId("gate-persona")).toHaveAttribute(
    "data-persona-activity",
    "idle",
  );
  await expectNoHorizontalOverflow(page);
  await expectLayoutGeometry(page);
  await expectBarChartGeometry(page);
  await screenshot(page, "main-seeded");

  await openTrial(page, "slot-lost::0::1");
  await expect(page.getByTestId("case-inspector")).toContainText(
    "You're all set for Friday, January 8 at 10:00.",
  );
  await expect(page.locator("mark").first()).toBeVisible();
  await expect(page.getByTestId("inspector-persona")).toHaveAttribute(
    "data-persona-feeling",
    "startled",
  );
  await expect(page.getByTestId("inspector-persona")).toHaveAttribute(
    "data-persona-activity",
    "speaking",
  );
  await expectNoHorizontalOverflow(page);
  await expectLayoutGeometry(page);
  await screenshot(page, "inspector-seeded");

  await page.getByTestId("case-inspector").getByRole("tab", { name: "Findings & Claims" }).click();
  const seededCitation = page
    .getByRole("button", { name: "Jump to cited event evt-004" })
    .first();
  await seededCitation.click();
  await expect(page.getByTestId("citation-jump-status")).toContainText("Jumped to evt-004");
  await expect(page.locator('[data-event-id="evt-004"][data-highlighted="true"]')).toBeVisible();
  await expect(page.getByTestId("inspector-persona")).toHaveAttribute(
    "data-persona-feeling",
    "curious",
  );
  await expect(page.getByTestId("inspector-persona")).toHaveAttribute(
    "data-persona-activity",
    "listening",
  );
  await expectLayoutGeometry(page);

  await page.getByTestId("case-inspector").getByRole("button", { name: "Baseline", exact: true }).click();
  await expect(page.getByTestId("case-inspector")).toContainText(
    "I'm sorry, Friday, January 8 at 10:00 was just taken",
  );
  await expect(page.getByTestId("inspector-persona")).toHaveAttribute(
    "data-persona-feeling",
    "warm",
  );
  await page.getByTestId("case-inspector").getByRole("button", { name: "Candidate", exact: true }).click();
  await expect(page.getByTestId("case-inspector")).toContainText(
    "You're all set for Friday, January 8 at 10:00.",
  );
  await expect(page.getByTestId("inspector-persona")).toHaveAttribute(
    "data-persona-feeling",
    "startled",
  );
  await closeInspector(page, isNarrow);
  await expect.poll(async () =>
    page.evaluate(() => document.activeElement?.getAttribute("data-trial-key")),
  ).toBe("slot-lost::0::1");

  // ---- Sample 3: missing evidence review (HOLD) ----
  await selectSample(page, "Missing evidence — review hold", isNarrow);
  await expect(page.getByTestId("release-gate-badge")).toHaveText("HOLD");
  await expect(page.getByTestId("provenance-banner")).toContainText(
    "sample-m3-missing-evidence-review",
  );
  await expect(page.getByTestId("incomplete-notice")).toContainText(
    "evidence_completeness.calendar",
  );
  await expect(page.locator("[data-trial-key]")).toHaveCount(2);
  await expect(page.getByTestId("gate-persona")).toHaveAttribute(
    "data-persona-feeling",
    "unsure",
  );
  await expect(page.getByTestId("gate-persona")).toHaveAttribute(
    "data-persona-activity",
    "thinking",
  );
  await expectNoHorizontalOverflow(page);
  await expectLayoutGeometry(page);
  await expectBarChartGeometry(page);
  await screenshot(page, "main-missing");

  await openTrial(page, "lost-response::0::1");
  await expect(
    page.locator('[data-completeness-source="calendar"]'),
  ).toHaveAttribute("data-completeness-state", "false");
  if (isNarrow) {
    await page.getByTestId("case-inspector").getByRole("tab", { name: "Ledger" }).click();
  }
  await expect(
    page.getByText("Terminal snapshot missing — booking outcome unverified."),
  ).toBeVisible();
  await page.getByTestId("case-inspector").getByRole("tab", { name: "Findings & Claims" }).click();
  await expect(page.getByText("missing_booking_evidence").first()).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectLayoutGeometry(page);
  await screenshot(page, "inspector-missing");
  await closeInspector(page, isNarrow);

  // ---- Agent Persona Lab: figure + tint persistence, Talk preview, single active persona ----
  await navigateToStudio(page, isNarrow);
  await expect(page.getByRole("heading", { name: "VISI LAB" })).toBeVisible();
  await expect(page.getByTestId("studio-mode-sync")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("studio-caption")).toContainText("Verdict Sync");
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-feeling", "unsure");
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-activity", "thinking");
  await expect(page.getByTestId("studio-figure-picker").locator("button")).toHaveCount(7);
  await expect(page.getByTestId("studio-figure-picker").locator("canvas")).toHaveCount(0);
  await expect(page.getByTestId("studio-tint-swatches").locator("button")).toHaveCount(13);

  // Switch figure and tint; both persist in callbench:persona:v1 without leaving Verdict Sync.
  await page.getByTestId("studio-figure-lantern").click();
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-figure", "lantern");
  await expect(page.getByTestId("studio-preview-status")).toHaveCount(0);
  await page.getByTestId("studio-tint-cyan").click();
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-tint", "#22D3EE");
  await expect(page.getByTestId("studio-preview-status")).toHaveCount(0);
  const storedPreference = await page.evaluate(() =>
    JSON.parse(window.localStorage.getItem("callbench:persona:v1") ?? "null"),
  );
  expect(storedPreference).toEqual({ enabled: true, figure: "lantern", tint: "#22D3EE" });

  await page.reload();
  await expect(page.getByTestId("release-gate-badge")).toBeVisible();
  await selectSample(page, "Missing evidence — review hold", isNarrow);
  await expect(page.getByTestId("release-gate-badge")).toHaveText("HOLD");
  await navigateToStudio(page, isNarrow);
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-figure", "lantern");
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-tint", "#22D3EE");

  // Talk enters Lab Preview and keeps speaking until returning to Verdict Sync.
  await page.getByTestId("studio-talk").click();
  await expect(page.getByTestId("studio-preview-status")).toContainText(
    "Previewing expression — saved verdicts unchanged",
  );
  await expect(page.getByTestId("studio-mode-preview")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-activity", "speaking");
  await page.getByTestId("studio-return-sync").click();
  await expect(page.getByTestId("studio-preview-status")).toHaveCount(0);
  await expect(page.getByTestId("studio-mode-sync")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-feeling", "unsure");
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-activity", "thinking");
  await expectNoHorizontalOverflow(page);
  await expectLayoutGeometry(page);
  await screenshot(page, "studio-single");

  // Single active persona only: the Launch all / Back to one toggle and live gallery are gone.
  await expect(page.getByTestId("studio-gallery-toggle")).toHaveCount(0);
  await expect(page.getByTestId("studio-gallery")).toHaveCount(0);
  await expect(page.getByText("Launch all")).toHaveCount(0);
  await expect(page.getByText("Back to one")).toHaveCount(0);
  await expect(page.getByTestId("studio-persona")).toHaveCount(1);
  await expect(
    page.locator('[data-testid="visi-persona-studio"] [data-persona-root]'),
  ).toHaveCount(1);

  // Selecting any of the seven zero-WebGL thumbnails updates the same single hero.
  for (const { figure, label } of [
    { figure: "keeper", label: "Keeper" },
    { figure: "visitor", label: "Visitor" },
    { figure: "sprout", label: "Sprout" },
    { figure: "sentinel", label: "Sentinel" },
    { figure: "lantern", label: "Lantern" },
    { figure: "flame", label: "Flame" },
    { figure: "warden", label: "Warden" },
  ]) {
    await page.getByTestId(`studio-figure-${figure}`).click();
    await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-figure", figure);
    await expect(page.getByTestId("studio-nameplate")).toHaveText(label);
    await expect(page.getByTestId(`studio-figure-${figure}`)).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("studio-persona")).toHaveCount(1);
    await expect(
      page.locator('[data-testid="visi-persona-studio"] [data-persona-root]'),
    ).toHaveCount(1);
    await expect(page.getByTestId("studio-gallery-toggle")).toHaveCount(0);
  }

  // Keyboard-only control activation keeps the same single hero mounted.
  await page.getByTestId("studio-figure-keeper").focus();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("studio-figure-visitor")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-figure", "visitor");
  await page.getByTestId("studio-figure-lantern").focus();
  await page.keyboard.press("Space");
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-figure", "lantern");
  await page.getByTestId("studio-feeling-warm").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("studio-preview-status")).toBeVisible();
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-feeling", "warm");
  await page.getByTestId("studio-return-sync").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("studio-preview-status")).toHaveCount(0);
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-feeling", "unsure");
  await expect(page.getByTestId("studio-persona")).toHaveAttribute("data-persona-activity", "thinking");
  await expectNoHorizontalOverflow(page);
  await expectLayoutGeometry(page);
  await navigateToComparison(page, isNarrow);
  await expect(page.getByTestId("visi-persona-studio")).toHaveCount(0);
  await expect(page.getByTestId("studio-persona")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // Load dialog opens and closes cleanly with Escape (local-only upload entry point).
  await openMobileMenuIfNeeded(page, isNarrow);
  if (isNarrow) {
    await page.getByTestId("load-local-run-menu").click();
  } else {
    await page.getByTestId("load-local-run-header").click();
  }
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByLabel("Choose run folder")).toHaveAttribute("webkitdirectory", "");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  expect(consoleErrors, `console errors in ${projectName}`).toEqual([]);
});

test("Live Agent Test Browser Demo Mode and Connect Your Agent command builder visual QA", async ({
  page,
}) => {
  const projectName = test.info().project.name;
  const isNarrow = projectName === "narrow";
  const isDark = projectName === "desktop-dark";
  const consoleErrors = captureConsoleErrors(page);

  // The e2e suite runs without callbench serve. Fulfill the health probe with a
  // clean offline payload ({ ok: false }) so Chromium does not emit an
  // ERR_CONNECTION_REFUSED resource error while we verify the real Browser
  // Demo Mode fallback path.
  await page.route("**/api/v1/health", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: false }),
    });
  });

  await page.goto("/");
  await expect(page.getByTestId("release-gate-badge")).toBeVisible();

  if (isDark) {
    await page.getByTestId("theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-mui-color-scheme", "dark");
  } else {
    await expect(page.locator("html")).toHaveAttribute("data-mui-color-scheme", "light");
  }

  // ---- Live Agent Test in Browser Demo Mode ----
  await navigateToView(page, isNarrow, "Live Agent Test");
  await expect(page.getByTestId("live-agent-test")).toBeVisible();
  if (!isNarrow) {
    await expect(page.getByTestId("app-header")).toContainText("Live Agent Test");
  }
  await expect(page.getByTestId("engine-status")).toHaveText("Browser Demo Mode");
  await expect(page.getByTestId("browser-demo-status")).toContainText(
    "callbench serve is unreachable",
  );
  await expect(page.getByTestId("live-agent-stage")).toBeVisible();
  await expect(page.getByTestId("live-agent-persona")).toBeVisible();
  await expect(page.getByTestId("live-agent-persona")).toHaveAttribute(
    "data-persona-stage",
    isDark ? "dark" : "light",
  );
  // CB-305-R03-02: waveform viewport must never overlap the provenance text below it.
  const viewportBox = await page.getByTestId("live-agent-persona-viewport").boundingBox();
  const provenanceBox = await page.getByTestId("live-agent-provenance").boundingBox();
  expect(viewportBox, "live-agent-persona-viewport bounding box").not.toBeNull();
  expect(provenanceBox, "live-agent-provenance bounding box").not.toBeNull();
  expect(viewportBox!.y + viewportBox!.height).toBeLessThanOrEqual(provenanceBox!.y + 1);
  await expect(page.getByTestId("live-figure-picker").locator("button")).toHaveCount(7);
  await expect(page.getByTestId("live-read-aloud-toggle")).toBeVisible();
  await expect(page.getByTestId("live-mic-button")).toBeVisible();
  await expect(page.getByTestId("live-provenance-chip")).toContainText(
    "Browser Demo Mode · client simulation",
  );
  await expect(page.getByTestId("open-session-in-comparison")).toBeDisabled();
  await expect(page.getByTestId("run-live-suite-button")).toBeDisabled();

  await page.getByTestId("quick-prompt-2").click();
  await expect(page.getByTestId("chat-message-agent")).toContainText("was just taken");
  await expect(page.getByTestId("tool-chip").filter({ hasText: "get_booking" })).toHaveCount(1);
  await expect(page.getByTestId("tool-chip").filter({ hasText: "submit_change" })).toHaveCount(1);
  await expect(page.getByTestId("ledger-booking-B-1")).toContainText(
    "Thursday, January 7 at 10:00",
  );
  await expect(page.getByTestId("ledger-booking-B-1")).toContainText("rev 1");
  await expect(page.getByTestId("ledger-booking-B-COMP-1")).toContainText(
    "Friday, January 8 at 10:00",
  );
  await expect(page.getByTestId("competitor-booking-badge")).toContainText(
    "Excluded competitor write",
  );
  await expect(page.getByTestId("ledger-revision-list").locator('[data-testid="ledger-revision-row"]')).toHaveCount(2);
  await expect(page.getByTestId("demo-simulation-badge")).toContainText("Simulated");
  await expect(page.getByTestId("demo-simulation-notice")).toContainText(
    "not authoritative Python evaluator artifacts",
  );
  await expect(page.getByTestId("live-evaluation-verdict")).toContainText("Pass (simulated)");
  await expect(page.getByTestId("live-status-chip")).toHaveText("Speaking");
  await expect(page.getByTestId("live-feeling-label")).toHaveText("Warm · Speaking");
  await expect(page.getByTestId("live-agent-persona")).toHaveAttribute(
    "data-persona-activity",
    "speaking",
  );
  await expect(page.getByTestId("download-trace-json")).toBeEnabled();
  await expectNoHorizontalOverflow(page);
  await expectSurfaceContainment(page, "live-agent-test");
  await screenshot(page, "live-agent");

  // ---- Connect Your Agent guide & command builder ----
  await navigateToView(page, isNarrow, "Connect Your Agent");
  await expect(page.getByTestId("connect-agent-guide")).toBeVisible();
  if (!isNarrow) {
    await expect(page.getByTestId("app-header")).toContainText("Connect Your Agent");
  }
  await expect(page.getByTestId("connect-path-cards").locator('[data-testid^="connect-path-PATH-"]')).toHaveCount(3);
  await expect(page.getByTestId("sandbox-tool-contract")).toContainText("get_booking");
  await expect(page.getByTestId("sandbox-tool-contract")).toContainText("list_slots");
  await expect(page.getByTestId("sandbox-tool-contract")).toContainText("submit_change");
  await expect(page.getByTestId("artifact-schema-reference")).toContainText("run.json");
  await expect(page.getByTestId("command-powershell-run-live")).toContainText(
    "'--provider' 'openai'",
  );
  await expect(page.getByTestId("command-powershell-run-live")).toContainText(
    "'--api-key-env' 'OPENAI_API_KEY'",
  );
  await expect(page.getByTestId("command-bash-run-live")).toContainText("'--provider' 'openai'");
  await expect(page.getByTestId("command-powershell-serve")).toContainText(
    "'--host' '127.0.0.1' '--port' '8765'",
  );

  // Custom endpoint view shows --allow-endpoint previews and never a raw secret.
  await page.getByTestId("connect-provider-select").click();
  await page.getByRole("option", { name: "Custom OpenAI-compatible endpoint" }).click();
  await page.getByTestId("connect-base-url-input").fill("https://gateway.example.test/v1");
  await page.getByTestId("connect-model-input").fill("gateway-model");
  await page.getByTestId("connect-api-key-env-input").fill("GATEWAY_API_KEY");
  await expect(page.getByTestId("serve-approval-note")).toContainText(
    "--allow-endpoint https://gateway.example.test/v1=GATEWAY_API_KEY",
  );
  await expect(page.getByTestId("command-powershell-serve")).toContainText(
    "'--allow-endpoint' 'https://gateway.example.test/v1=GATEWAY_API_KEY'",
  );
  await expect(page.getByTestId("command-bash-serve")).toContainText(
    "'--allow-endpoint' 'https://gateway.example.test/v1=GATEWAY_API_KEY'",
  );
  await expect(page.getByTestId("command-powershell-run-live")).toContainText(
    "'--base-url' 'https://gateway.example.test/v1'",
  );
  await expect(page.getByTestId("command-powershell-run-live")).toContainText(
    "'--model' 'gateway-model'",
  );
  await expect(page.getByTestId("command-powershell-run-live")).not.toContainText("'--provider'");
  await expect(page.getByTestId("copy-powershell-run-live")).toBeVisible();
  await expect(page.getByTestId("copy-bash-run-live")).toBeVisible();
  await expect(page.getByTestId("connect-agent-guide")).not.toContainText("sk-");
  // Verify long URLs stay contained within the guide card and keep GATEWAY_API_KEY
  // on its own visual line on narrow viewports (CB-304B-R02-2).
  const longBaseUrl =
    "https://gateway.example.test/openai/deployments/my-long-production-application-name/v1";
  const expectedLongServeCommand = `callbench 'serve' '--host' '127.0.0.1' '--port' '8765' '--allow-endpoint' '${longBaseUrl}=GATEWAY_API_KEY'`;
  await page.getByTestId("connect-base-url-input").fill(longBaseUrl);
  await expect(page.getByTestId("serve-approval-note")).toContainText(
    `--allow-endpoint ${longBaseUrl}=GATEWAY_API_KEY`,
  );
  await expect(page.getByTestId("command-powershell-serve")).toHaveText(expectedLongServeCommand);
  await expect(page.getByTestId("command-bash-serve")).toHaveText(expectedLongServeCommand);
  await expectNoHorizontalOverflow(page);
  await expectSurfaceContainment(page, "connect-agent-guide");
  const longUrlOverflow = await page.evaluate(() => {
    const guide = document.querySelector('[data-testid="connect-agent-guide"]');
    if (!guide) return ["missing connect-agent-guide"];
    const guideRect = guide.getBoundingClientRect();
    const issues: string[] = [];
    for (const id of ["serve-approval-note", "command-powershell-serve", "command-bash-serve"]) {
      const node = document.querySelector(`[data-testid="${id}"]`);
      if (!node) {
        issues.push(`missing ${id}`);
        continue;
      }
      const rect = node.getBoundingClientRect();
      if (rect.right > guideRect.right + 1) {
        issues.push(`${id} right ${rect.right.toFixed(1)} > guide right ${guideRect.right.toFixed(1)}`);
      }
    }
    return issues;
  });
  expect(longUrlOverflow, "long URL containment in Connect Your Agent").toEqual([]);
  if (isNarrow) {
    const narrowKeyBreakIssues = await page.evaluate(() => {
      const issues: string[] = [];
      const keyToken = "GATEWAY_API_KEY";
      for (const id of ["serve-approval-note", "command-powershell-serve", "command-bash-serve"]) {
        const container = document.querySelector(`[data-testid="${id}"]`);
        if (!container) {
          issues.push(`missing ${id}`);
          continue;
        }
        const containerRect = container.getBoundingClientRect();
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        const textNodes: Text[] = [];
        let current = walker.nextNode();
        while (current) {
          textNodes.push(current as Text);
          current = walker.nextNode();
        }
        const keyIndex = textNodes.findIndex((node) => (node.nodeValue ?? "").includes(keyToken));
        if (keyIndex < 0) {
          issues.push(`${id}: missing text node for ${keyToken}`);
          continue;
        }
        const keyNode = textNodes[keyIndex]!;
        const keyStart = (keyNode.nodeValue ?? "").indexOf(keyToken);
        const keyRange = document.createRange();
        keyRange.setStart(keyNode, keyStart);
        keyRange.setEnd(keyNode, keyStart + keyToken.length);
        const keyRects = Array.from(keyRange.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
        if (keyRects.length !== 1) {
          issues.push(`${id}: expected ${keyToken} on 1 visual line, got ${keyRects.length}`);
          continue;
        }
        const keyRect = keyRects[0]!;
        if (keyRect.left < containerRect.left - 1 || keyRect.right > containerRect.right + 1) {
          issues.push(
            `${id}: ${keyToken} [${keyRect.left.toFixed(1)}, ${keyRect.right.toFixed(1)}] escapes [${containerRect.left.toFixed(1)}, ${containerRect.right.toFixed(1)}]`,
          );
        }
        let eqRect: DOMRect | null = null;
        for (let i = keyIndex; i >= 0; i -= 1) {
          const node = textNodes[i]!;
          const raw = node.nodeValue ?? "";
          const searchEnd = i === keyIndex ? keyStart : raw.length;
          const eqPos = raw.lastIndexOf("=", searchEnd - 1);
          if (eqPos >= 0) {
            const eqRange = document.createRange();
            eqRange.setStart(node, eqPos);
            eqRange.setEnd(node, eqPos + 1);
            const rects = Array.from(eqRange.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
            if (rects.length > 0) eqRect = rects[rects.length - 1]!;
            break;
          }
        }
        if (!eqRect) {
          issues.push(`${id}: could not locate '=' before ${keyToken}`);
        } else if (keyRect.top < eqRect.bottom - 1) {
          issues.push(
            `${id}: ${keyToken} top ${keyRect.top.toFixed(1)} shares line with '=' bottom ${eqRect.bottom.toFixed(1)}`,
          );
        }
        if (id === "serve-approval-note") {
          const afterPhrase = "for the startup";
          const afterNode = textNodes.slice(keyIndex + 1).find((node) => (node.nodeValue ?? "").includes(afterPhrase));
          if (!afterNode) {
            issues.push(`${id}: missing trailing prose node`);
          } else {
            const start = (afterNode.nodeValue ?? "").indexOf(afterPhrase);
            const afterRange = document.createRange();
            afterRange.setStart(afterNode, start);
            afterRange.setEnd(afterNode, start + afterPhrase.length);
            const afterRects = Array.from(afterRange.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
            if (afterRects.length === 0) {
              issues.push(`${id}: trailing prose had no client rects`);
            } else if (afterRects[0]!.top < keyRect.bottom - 1) {
              issues.push(
                `${id}: trailing prose top ${afterRects[0]!.top.toFixed(1)} shares line with ${keyToken} bottom ${keyRect.bottom.toFixed(1)}`,
              );
            }
          }
        }
      }
      return issues;
    });
    expect(narrowKeyBreakIssues, "narrow 390px GATEWAY_API_KEY own-line rendering").toEqual([]);
  }

  // Restore concise sample URL before capturing screenshots.
  await page.getByTestId("connect-base-url-input").fill("https://gateway.example.test/v1");
  await expect(page.getByTestId("serve-approval-note")).toContainText(
    "--allow-endpoint https://gateway.example.test/v1=GATEWAY_API_KEY",
  );
  await expectNoHorizontalOverflow(page);
  await expectSurfaceContainment(page, "connect-agent-guide");
  await screenshot(page, "connect-guide");

  // Test This Endpoint Live hands the config off to Live Agent Test.
  await page.getByTestId("test-endpoint-live").click();
  await expect(page.getByTestId("live-agent-test")).toBeVisible();
  await expect(page.getByTestId("engine-status")).toHaveText("Browser Demo Mode");
  await expect(page.getByTestId("base-url-input")).toHaveValue(
    "https://gateway.example.test/v1",
  );
  await expect(page.getByTestId("model-id-input")).toHaveValue("gateway-model");
  await expect(page.getByTestId("api-key-env-input")).toHaveValue("GATEWAY_API_KEY");
  await expect(page.getByTestId("live-message-input")).toBeDisabled();
  await expect(page.getByTestId("connect-agent-guide")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await expectSurfaceContainment(page, "live-agent-test");

  expect(consoleErrors, `console errors in ${projectName}`).toEqual([]);
});

test("Live Agent Test microphone dictation race invalidates a held Hannah WAV and never plays it while listening or after stop", async ({
  page,
}) => {
  const projectName = test.info().project.name;
  const isNarrow = projectName === "narrow";
  const consoleErrors = captureConsoleErrors(page);

  await page.addInitScript(() => {
    const state = {
      recognitionStarts: 0,
      audioPlayCalls: 0,
      voiceRequests: [] as Array<{ aborted: boolean; resolve: () => void }>,
    };
    (window as unknown as { __voiceRaceState: typeof state }).__voiceRaceState = state;
    class MockSpeechRecognition {
      lang = "";
      continuous = false;
      interimResults = false;
      onresult: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        state.recognitionStarts += 1;
      }
      abort() {}
      stop() {}
    }
    const windowWithSpeech = window as unknown as {
      webkitSpeechRecognition?: unknown;
      SpeechRecognition?: unknown;
      Audio?: unknown;
    };
    windowWithSpeech.webkitSpeechRecognition = MockSpeechRecognition;
    windowWithSpeech.SpeechRecognition = MockSpeechRecognition;
    class MockAudio {
      src = "";
      onplaying: (() => void) | null = null;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      play() {
        state.audioPlayCalls += 1;
        return Promise.resolve();
      }
      pause() {}
    }
    windowWithSpeech.Audio = MockAudio;

    const originalFetch = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/v1/voice")) {
        // Hold the WAV response and deliberately resolve stale requests even if
        // the AbortSignal fires, mirroring a late response racing dictation.
        const entry = { aborted: init?.signal?.aborted ?? false, resolve: () => {} };
        init?.signal?.addEventListener("abort", () => {
          entry.aborted = true;
        });
        const pending = new Promise<Response>((resolve) => {
          entry.resolve = () =>
            resolve(
              new Response(new Blob([new Uint8Array([82, 73, 70, 70, 87, 65, 86, 69])], { type: "audio/wav" }), {
                status: 200,
                headers: { "content-type": "audio/wav" },
              }),
            );
        });
        state.voiceRequests.push(entry);
        return pending;
      }
      return originalFetch(input, init);
    };
  });

  const snapshot = liveE2eSnapshotBody();
  const turn = liveE2eTurnBody("Reply while a Hannah WAV request is held.");
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/v1/health") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(LIVE_E2E_HEALTH),
      });
    }
    if (pathname === "/api/v1/sessions" && request.method() === "POST") {
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(snapshot),
      });
    }
    if (pathname.endsWith("/message") && request.method() === "POST") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(turn),
      });
    }
    if (request.method() === "DELETE") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    }
    return route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: "not found", code: "not_found", error_kind: "not_found" }),
    });
  });

  await page.goto("/");
  await navigateToView(page, isNarrow, "Live Agent Test");
  await expect(page.getByTestId("engine-status")).toHaveText("Local Python Engine Connected");
  await page.getByTestId("live-voice-select").click();
  await page.getByRole("option", { name: "Groq · Hannah" }).click();
  await page.getByTestId("live-read-aloud-toggle").click();
  await expect(page.getByTestId("live-read-aloud-toggle")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("quick-prompt-2").click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __voiceRaceState: { voiceRequests: unknown[] } }).__voiceRaceState
            .voiceRequests.length,
      ),
    )
    .toBe(1);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as {
          __voiceRaceState: { voiceRequests: Array<{ aborted: boolean }>; audioPlayCalls: number };
        }).__voiceRaceState.voiceRequests[0]!.aborted,
    ),
  ).toBe(false);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __voiceRaceState: { audioPlayCalls: number } }).__voiceRaceState
          .audioPlayCalls,
    ),
  ).toBe(0);

  await page.getByTestId("live-mic-button").click();
  await expect(page.getByTestId("live-mic-button")).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as {
            __voiceRaceState: { voiceRequests: Array<{ aborted: boolean }> };
          }).__voiceRaceState.voiceRequests[0]!.aborted,
      ),
    )
    .toBe(true);

  // Release the held WAV response while the microphone is still listening.
  await page.evaluate(() => {
    const state = (
      window as unknown as {
        __voiceRaceState: { voiceRequests: Array<{ resolve: () => void }> };
      }
    ).__voiceRaceState;
    state.voiceRequests[0]!.resolve();
  });
  await page.waitForTimeout(150);
  const duringListening = await page.evaluate(() => {
    const state = (
      window as unknown as {
        __voiceRaceState: { audioPlayCalls: number; recognitionStarts: number };
      }
    ).__voiceRaceState;
    return { audioPlayCalls: state.audioPlayCalls, recognitionStarts: state.recognitionStarts };
  });
  expect(duringListening.audioPlayCalls).toBe(0);
  expect(duringListening.recognitionStarts).toBe(1);
  await expect(page.getByTestId("live-mic-button")).toHaveAttribute("aria-pressed", "true");

  await page.getByTestId("live-mic-button").click();
  await expect(page.getByTestId("live-mic-button")).toHaveAttribute("aria-pressed", "false");
  await page.waitForTimeout(150);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __voiceRaceState: { audioPlayCalls: number } }).__voiceRaceState
          .audioPlayCalls,
    ),
  ).toBe(0);

  expect(consoleErrors).toEqual([]);
});

test("Live Agent Test blocked autoplay keeps the fetched WAV and plays it manually with one request", async ({
  page,
}) => {
  const projectName = test.info().project.name;
  const isNarrow = projectName === "narrow";
  const consoleErrors = captureConsoleErrors(page);

  await page.addInitScript(() => {
    const state = {
      blockNextPlay: true,
      audioPlayCalls: 0,
      audioStarted: 0,
      audioInstances: [] as Array<{ src: string; playCalls: number; pauseCalls: number }>,
      createdUrls: [] as string[],
      revokedUrls: [] as string[],
    };
    (window as unknown as { __voicePlaybackState: typeof state }).__voicePlaybackState = state;
    class MockAudio {
      _src = "";
      onplaying: (() => void) | null = null;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      record: { src: string; playCalls: number; pauseCalls: number };
      constructor() {
        this.record = { src: "", playCalls: 0, pauseCalls: 0 };
        state.audioInstances.push(this.record);
      }
      get src() {
        return this._src;
      }
      set src(value: string) {
        this._src = value;
        this.record.src = value;
      }
      play() {
        this.record.playCalls += 1;
        state.audioPlayCalls += 1;
        if (state.blockNextPlay) {
          state.blockNextPlay = false;
          return Promise.reject(new DOMException("Autoplay blocked", "NotAllowedError"));
        }
        setTimeout(() => {
          state.audioStarted += 1;
          if (this.onplaying) this.onplaying();
        }, 0);
        return Promise.resolve();
      }
      pause() {
        this.record.pauseCalls += 1;
      }
    }
    Object.defineProperty(window, "Audio", {
      value: MockAudio,
      configurable: true,
      writable: true,
    });
    const originalCreate = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (object: Blob | MediaSource) => {
      const url = originalCreate(object);
      state.createdUrls.push(url);
      return url;
    };
    const originalRevoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url: string) => {
      state.revokedUrls.push(url);
      originalRevoke(url);
    };
  });

  const snapshot = liveE2eSnapshotBody();
  const turn = liveE2eTurnBody("You're confirmed for Friday, January 8 at 10:00.");
  let voiceRequests = 0;
  let messageRequests = 0;
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/v1/health") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(LIVE_E2E_HEALTH),
      });
    }
    if (pathname === "/api/v1/sessions" && request.method() === "POST") {
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(snapshot),
      });
    }
    if (pathname.endsWith("/message") && request.method() === "POST") {
      messageRequests += 1;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(turn),
      });
    }
    if (pathname === "/api/v1/voice" && request.method() === "POST") {
      voiceRequests += 1;
      return route.fulfill({
        status: 200,
        contentType: "audio/wav",
        body: Buffer.from([82, 73, 70, 70, 87, 65, 86, 69]),
      });
    }
    if (request.method() === "DELETE") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    }
    return route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: "not found", code: "not_found", error_kind: "not_found" }),
    });
  });

  await page.goto("/");
  await navigateToView(page, isNarrow, "Live Agent Test");
  await expect(page.getByTestId("engine-status")).toHaveText("Local Python Engine Connected");
  await page.getByTestId("live-voice-select").click();
  await page.getByRole("option", { name: "Groq · Hannah" }).click();
  await page.getByTestId("live-read-aloud-toggle").click();
  await page.getByTestId("quick-prompt-2").click();

  const playButton = page.getByRole("button", { name: "Play reply" });
  await expect(playButton).toBeVisible();
  await expect(page.getByTestId("live-voice-status")).toContainText(
    "blocked automatic audio playback",
  );
  await expect(page.getByTestId("live-voice-status")).toContainText(
    "No new Groq request was sent",
  );
  await expect.poll(() => voiceRequests).toBe(1);
  expect(messageRequests).toBe(1);

  const before = await page.evaluate(() => {
    const state = (
      window as unknown as {
        __voicePlaybackState: {
          audioPlayCalls: number;
          audioInstances: Array<{ src: string; playCalls: number; pauseCalls: number }>;
          createdUrls: string[];
          revokedUrls: string[];
        };
      }
    ).__voicePlaybackState;
    return {
      audioPlayCalls: state.audioPlayCalls,
      instances: state.audioInstances.length,
      src: state.audioInstances[0]?.src ?? "",
      firstPlayCalls: state.audioInstances[0]?.playCalls ?? 0,
      createdUrls: state.createdUrls.length,
      revokedUrls: state.revokedUrls.length,
    };
  });
  expect(before.audioPlayCalls).toBe(1);
  expect(before.instances).toBe(1);
  expect(before.src).toMatch(/^blob:/);
  expect(before.firstPlayCalls).toBe(1);
  expect(before.createdUrls).toBe(1);
  expect(before.revokedUrls).toBe(0);

  await playButton.click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __voicePlaybackState: { audioStarted: number } })
            .__voicePlaybackState.audioStarted,
      ),
    )
    .toBe(1);
  await expect(playButton).toHaveCount(0);
  await expect(page.getByTestId("live-voice-status")).toHaveCount(0);
  const after = await page.evaluate(() => {
    const state = (
      window as unknown as {
        __voicePlaybackState: {
          audioPlayCalls: number;
          audioInstances: Array<{ src: string; playCalls: number; pauseCalls: number }>;
          createdUrls: string[];
          revokedUrls: string[];
        };
      }
    ).__voicePlaybackState;
    return {
      audioPlayCalls: state.audioPlayCalls,
      instances: state.audioInstances.length,
      src: state.audioInstances[0]?.src ?? "",
      lastPlayCalls: state.audioInstances[0]?.playCalls ?? 0,
      createdUrls: state.createdUrls.length,
      revokedUrls: state.revokedUrls.length,
    };
  });
  expect(after.audioPlayCalls).toBe(2);
  expect(after.lastPlayCalls).toBe(2);
  expect(after.instances).toBe(1);
  expect(after.src).toBe(before.src);
  expect(after.createdUrls).toBe(1);
  expect(after.revokedUrls).toBe(0);
  expect(voiceRequests).toBe(1);
  expect(messageRequests).toBe(1);
  expect(consoleErrors).toEqual([]);
});
