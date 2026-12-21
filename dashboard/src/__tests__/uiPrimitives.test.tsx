import type { ReactElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  CallBenchLogo,
  CharacterAuraTile,
  LuminousStageBackdrop,
  PathCardBadge,
  PathSelectedCheck,
  TactileButton,
  TactileSegmentedControl,
} from "@/components/ui";
import AppTheme from "@/theme/AppTheme";

function renderWithTheme(ui: ReactElement) {
  return render(<AppTheme>{ui}</AppTheme>);
}

describe("TactileButton", () => {
  it("renders a native type=button with data-testid, handles clicks, and supports disabled", async () => {
    const onClick = vi.fn();
    const user = userEvent.setup();
    const { rerender } = renderWithTheme(
      <TactileButton data-testid="tactile" onClick={onClick}>
        Save
      </TactileButton>,
    );
    const button = screen.getByTestId("tactile");
    expect(button.tagName).toBe("BUTTON");
    expect(button).toHaveAttribute("type", "button");
    await user.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <AppTheme>
        <TactileButton data-testid="tactile" disabled onClick={onClick}>
          Save
        </TactileButton>
      </AppTheme>,
    );
    expect(screen.getByTestId("tactile")).toBeDisabled();
    fireEvent.click(screen.getByTestId("tactile"));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("renders all tone variants with their test ids and labels", () => {
    renderWithTheme(
      <div>
        <TactileButton tone="violet" data-testid="tone-violet">
          Violet
        </TactileButton>
        <TactileButton tone="neutral" data-testid="tone-neutral">
          Neutral
        </TactileButton>
        <TactileButton tone="subtle" data-testid="tone-subtle">
          Subtle
        </TactileButton>
        <TactileButton tone="ghost" data-testid="tone-ghost">
          Ghost
        </TactileButton>
      </div>,
    );
    expect(screen.getByTestId("tone-violet")).toHaveTextContent("Violet");
    expect(screen.getByTestId("tone-neutral")).toHaveTextContent("Neutral");
    expect(screen.getByTestId("tone-subtle")).toHaveTextContent("Subtle");
    expect(screen.getByTestId("tone-ghost")).toHaveTextContent("Ghost");
  });

  it("renders label text inside a raised content wrapper above the shimmer layer", () => {
    renderWithTheme(
      <TactileButton tone="violet" data-testid="layered-btn">
        Test This Endpoint Live
      </TactileButton>,
    );
    const button = screen.getByTestId("layered-btn");
    const contentWrapper = button.firstElementChild as HTMLElement;
    expect(contentWrapper).toHaveTextContent("Test This Endpoint Live");
    expect(contentWrapper).toHaveStyle({ position: "relative", zIndex: "1" });
  });
});

describe("TactileSegmentedControl", () => {
  it("sets aria-pressed, forwards option test ids, reports changes, and forwards wrapper test id", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    renderWithTheme(
      <TactileSegmentedControl<"powershell" | "bash">
        ariaLabel="Shell"
        testId="shell-toggle"
        value="powershell"
        onChange={onChange}
        options={[
          { value: "powershell", label: "PowerShell", testId: "shell-ps" },
          { value: "bash", label: "Bash", testId: "shell-bash" },
        ]}
      />,
    );
    expect(screen.getByTestId("shell-toggle")).toHaveAttribute("role", "group");
    expect(screen.getByTestId("shell-ps")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("shell-bash")).toHaveAttribute("aria-pressed", "false");
    await user.click(screen.getByTestId("shell-bash"));
    expect(onChange).toHaveBeenCalledWith("bash");
  });
});

describe("CharacterAuraTile", () => {
  it("renders zero canvas elements, exposes selected state, and invokes onClick", async () => {
    const onClick = vi.fn();
    const user = userEvent.setup();
    renderWithTheme(
      <CharacterAuraTile
        figure="sprout"
        label="Sprout"
        selected
        tint={null}
        onClick={onClick}
        testId="aura-sprout"
        ariaLabel="Select Sprout figure"
      />,
    );
    const tile = screen.getByTestId("aura-sprout");
    expect(tile.tagName).toBe("BUTTON");
    expect(tile.querySelectorAll("canvas")).toHaveLength(0);
    expect(tile).toHaveAttribute("aria-pressed", "true");
    expect(tile).toHaveAttribute("aria-label", "Select Sprout figure");
    await user.click(tile);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("supports surface=dark without canvas elements while preserving aria-pressed", () => {
    renderWithTheme(
      <CharacterAuraTile
        figure="visitor"
        label="Visitor"
        selected
        surface="dark"
        tint={null}
        testId="aura-visitor-dark"
        ariaLabel="Select Visitor figure"
      />,
    );
    const tile = screen.getByTestId("aura-visitor-dark");
    expect(tile.querySelectorAll("canvas")).toHaveLength(0);
    expect(tile).toHaveAttribute("aria-pressed", "true");
  });
});

describe("CallBenchLogo and path badges", () => {
  it("render inline SVG marked aria-hidden", () => {
    const { container } = renderWithTheme(
      <div>
        <CallBenchLogo size={32} />
        <PathCardBadge kind="bridge" active />
        <PathCardBadge kind="cli" />
        <PathCardBadge kind="replay" />
        <PathSelectedCheck />
      </div>,
    );
    const svgs = Array.from(container.querySelectorAll("svg"));
    expect(svgs).toHaveLength(5);
    for (const svg of svgs) {
      expect(svg).toHaveAttribute("aria-hidden", "true");
      expect(svg.children.length).toBeGreaterThan(0);
    }
  });
});

describe("LuminousStageBackdrop", () => {
  it.each(["pedestal", "waveform", "ambient"] as const)(
    "renders the %s variant aria-hidden with pointer-events none",
    (variant) => {
      const { container } = renderWithTheme(
        <LuminousStageBackdrop
          variant={variant}
          voiceLevel={variant === "waveform" ? 0.6 : undefined}
          active={variant === "waveform"}
        />,
      );
      const backdrop = container.firstElementChild as HTMLElement;
      expect(backdrop).toHaveAttribute("aria-hidden", "true");
      expect(backdrop).toHaveStyle({ pointerEvents: "none" });
      expect(backdrop.querySelector("svg")).not.toBeNull();
      if (variant === "waveform") {
        expect(backdrop.querySelectorAll("rect").length).toBeGreaterThan(0);
      }
      if (variant === "pedestal") {
        expect(backdrop.querySelectorAll("ellipse").length).toBeGreaterThan(0);
      }
    },
  );
});
