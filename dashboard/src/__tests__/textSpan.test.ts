import { describe, expect, it } from "vitest";
import { highlightCodePointSpan, sliceCodePoints } from "@/lib/textSpan";

describe("sliceCodePoints", () => {
  it("slices ASCII text with before and after segments", () => {
    const result = sliceCodePoints("Hello world", 0, 5);
    expect(result).toEqual({
      valid: true,
      quote: "Hello",
      before: "",
      after: " world",
    });
  });

  it("slices emoji text at Python-compatible code-point offsets [16, 28)", () => {
    const text = "📅 Confirmed for Friday 10:00!";
    const result = sliceCodePoints(text, 16, 28);
    expect(result.valid).toBe(true);
    expect(result.quote).toBe("Friday 10:00");
    expect(result.before).toBe("📅 Confirmed for ");
    expect(result.after).toBe("!");
    // Raw UTF-16 slicing would shift by one code unit because of the surrogate pair.
    expect(text.slice(16, 28)).not.toBe(result.quote);
  });

  it("handles ZWJ emoji sequences without misaligning offsets", () => {
    const text = "👩‍👩‍👧‍👦 Confirmed for Friday 10:00!";
    const result = sliceCodePoints(text, 22, 34);
    expect(result.valid).toBe(true);
    expect(result.quote).toBe("Friday 10:00");
    expect(result.before).toBe("👩‍👩‍👧‍👦 Confirmed for ");
    expect(result.after).toBe("!");
    expect(Array.from(result.before).length).toBe(22);
  });

  it("rejects negative, out-of-bounds, reversed, and non-integer offsets", () => {
    const text = "abcde";
    for (const [start, end] of [
      [-1, 2],
      [0, 99],
      [4, 2],
      [2, 2],
      [1.5, 3],
      [Number.NaN, 3],
    ] as Array<[number, number]>) {
      const result = sliceCodePoints(text, start, end);
      expect(result.valid).toBe(false);
      expect(result.quote).toBe("");
      expect(result.before).toBe("");
      expect(result.after).toBe("");
      expect(result.reason).toBeTruthy();
    }
  });

  it("highlightCodePointSpan returns TextSegment[] for valid and invalid spans", () => {
    const valid = highlightCodePointSpan("📅 Confirmed for Friday 10:00!", 16, 28);
    expect(valid.valid).toBe(true);
    expect(valid.quote).toBe("Friday 10:00");
    expect(valid.segments).toEqual([
      { text: "📅 Confirmed for ", highlighted: false },
      { text: "Friday 10:00", highlighted: true },
      { text: "!", highlighted: false },
    ]);

    const invalid = highlightCodePointSpan("short", 10, 20);
    expect(invalid.valid).toBe(false);
    expect(invalid.reason).toBeTruthy();
    expect(invalid.segments).toEqual([{ text: "short", highlighted: false }]);
  });
});
