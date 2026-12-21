import { describe, expect, it, vi } from "vitest";
import {
  NOTES_STORAGE_PREFIX,
  attemptNoteKey,
  claimNoteKey,
  countNotesForAttempts,
  emptyNotesDocument,
  exportNotes,
  findingNoteKey,
  importNotes,
  loadNotes,
  notesStorageKey,
  saveNotes,
  setNote,
} from "@/lib/notes";

const FINGERPRINT = "fnv1a-0123456789abcdef";

describe("reviewer notes persistence and JSON import/export", () => {
  it("uses the exact localStorage key and round-trips notes", () => {
    expect(NOTES_STORAGE_PREFIX).toBe("callbench:notes:v1:");
    expect(notesStorageKey(FINGERPRINT)).toBe(`callbench:notes:v1:${FINGERPRINT}`);
    expect(attemptNoteKey("a1")).toBe("attempt:a1");
    expect(findingNoteKey("a1", "false_confirmation")).toBe("finding:a1:false_confirmation");
    expect(claimNoteKey("a1", "claim-1")).toBe("claim:a1:claim-1");

    const empty = loadNotes(FINGERPRINT);
    expect(empty).toEqual({ schema_version: 1, run_fingerprint: FINGERPRINT, notes: {} });

    let doc = emptyNotesDocument(FINGERPRINT);
    doc = setNote(
      doc,
      attemptNoteKey("a1"),
      { text: "needs triage", hold_reason: "missing calendar snapshot" },
      "2026-12-20T10:00:00.000Z",
    );
    doc = setNote(doc, findingNoteKey("a1", "missing_booking_evidence"), { text: "rule note" });
    doc = setNote(doc, claimNoteKey("a1", "claim-1"), { text: "claim note" });
    expect(Object.keys(doc.notes).sort()).toEqual([
      "attempt:a1",
      "claim:a1:claim-1",
      "finding:a1:missing_booking_evidence",
    ]);
    expect(saveNotes(doc)).toBe(true);
    expect(window.localStorage.getItem(notesStorageKey(FINGERPRINT))).toContain("needs triage");
    expect(loadNotes(FINGERPRINT)).toEqual(doc);

    // Updating text preserves hold_reason; clearing all content deletes the entry.
    const updated = setNote(doc, attemptNoteKey("a1"), { text: "updated" });
    expect(updated.notes["attempt:a1"]).toMatchObject({
      text: "updated",
      hold_reason: "missing calendar snapshot",
    });
    const cleared = setNote(updated, attemptNoteKey("a1"), { text: "", hold_reason: "" });
    expect(cleared.notes["attempt:a1"]).toBeUndefined();
    expect(countNotesForAttempts(doc, ["a1", "other"])).toBe(3);
    expect(countNotesForAttempts(doc, ["other"])).toBe(0);
  });

  it("exports schema v1 JSON and validates imports without corrupting existing notes", () => {
    let doc = emptyNotesDocument(FINGERPRINT);
    doc = setNote(doc, attemptNoteKey("a1"), { text: "original note" });
    saveNotes(doc);
    const exported = exportNotes(doc);
    const parsed = JSON.parse(exported) as {
      schema_version: number;
      run_fingerprint: string;
      notes: Record<string, { text: string; updated_at: string }>;
    };
    expect(parsed.schema_version).toBe(1);
    expect(parsed.run_fingerprint).toBe(FINGERPRINT);
    expect(parsed.notes["attempt:a1"]!.text).toBe("original note");
    expect(parsed.notes["attempt:a1"]!.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const roundTrip = importNotes(exported, FINGERPRINT);
    expect(roundTrip.ok).toBe(true);
    expect(roundTrip.document).toEqual(doc);

    const invalidJson = importNotes("{not json", FINGERPRINT);
    expect(invalidJson.ok).toBe(false);
    expect(invalidJson.error).toMatch(/Invalid JSON/);

    const badSchema = importNotes(
      JSON.stringify({ schema_version: 2, run_fingerprint: FINGERPRINT, notes: {} }),
      FINGERPRINT,
    );
    expect(badSchema.ok).toBe(false);
    expect(badSchema.error).toMatch(/schema validation failed/i);

    const badEntry = importNotes(
      JSON.stringify({
        schema_version: 1,
        run_fingerprint: FINGERPRINT,
        notes: { "attempt:a1": { text: 42, updated_at: "now" } },
      }),
      FINGERPRINT,
    );
    expect(badEntry.ok).toBe(false);

    const wrongRun = importNotes(
      JSON.stringify({
        schema_version: 1,
        run_fingerprint: "fnv1a-ffffffffffffffff",
        notes: {},
      }),
      FINGERPRINT,
    );
    expect(wrongRun.ok).toBe(false);
    expect(wrongRun.error).toMatch(/belong to run fingerprint/);

    // Rejected imports never touch the persisted notes.
    expect(loadNotes(FINGERPRINT).notes["attempt:a1"]?.text).toBe("original note");
  });

  it("fails gracefully when localStorage is unavailable, corrupt, or over quota", () => {
    const throwingStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
    } as unknown as Storage;
    const doc = setNote(emptyNotesDocument(FINGERPRINT), attemptNoteKey("a1"), {
      text: "memory only",
    });
    expect(saveNotes(doc, throwingStorage)).toBe(false);
    expect(loadNotes(FINGERPRINT, throwingStorage)).toEqual(emptyNotesDocument(FINGERPRINT));

    window.localStorage.setItem(notesStorageKey(FINGERPRINT), "{corrupt");
    expect(loadNotes(FINGERPRINT)).toEqual(emptyNotesDocument(FINGERPRINT));

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QUOTA_EXCEEDED");
    });
    expect(saveNotes(doc)).toBe(false);
    setItemSpy.mockRestore();
  });
});
