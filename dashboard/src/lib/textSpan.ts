/**
 * Python's `str` indices — as written by callbench's claim extractor and claim
 * auditor — are Unicode code-point offsets, not JavaScript UTF-16 code units.
 * `Array.from(text)` splits a string into code points, so slicing through it
 * stays aligned for emoji, ZWJ sequences, and other supplementary characters.
 */

export interface TextSegment {
  text: string;
  highlighted: boolean;
}

export interface SliceResult {
  valid: boolean;
  quote: string;
  before: string;
  after: string;
  reason?: string;
}

export function sliceCodePoints(text: string, start: number, end: number): SliceResult {
  const chars = Array.from(text);
  if (!Number.isInteger(start) || !Number.isInteger(end)) {
    return {
      valid: false,
      quote: "",
      before: "",
      after: "",
      reason: "Offsets must be integers.",
    };
  }
  if (start < 0 || end < 0) {
    return {
      valid: false,
      quote: "",
      before: "",
      after: "",
      reason: "Offsets must be non-negative.",
    };
  }
  if (end <= start) {
    return {
      valid: false,
      quote: "",
      before: "",
      after: "",
      reason: "End offset must be greater than start offset.",
    };
  }
  if (end > chars.length) {
    return {
      valid: false,
      quote: "",
      before: "",
      after: "",
      reason: `End offset ${end} is out of bounds for text length ${chars.length} code points.`,
    };
  }
  return {
    valid: true,
    quote: chars.slice(start, end).join(""),
    before: chars.slice(0, start).join(""),
    after: chars.slice(end).join(""),
  };
}

export interface HighlightResult {
  segments: TextSegment[];
  valid: boolean;
  quote: string;
  reason?: string;
}

export function highlightCodePointSpan(text: string, start: number, end: number): HighlightResult {
  const result = sliceCodePoints(text, start, end);
  if (!result.valid) {
    return {
      segments: [{ text, highlighted: false }],
      valid: false,
      quote: "",
      reason: result.reason,
    };
  }
  const segments: TextSegment[] = [];
  if (result.before) {
    segments.push({ text: result.before, highlighted: false });
  }
  segments.push({ text: result.quote, highlighted: true });
  if (result.after) {
    segments.push({ text: result.after, highlighted: false });
  }
  return { segments, valid: true, quote: result.quote };
}
