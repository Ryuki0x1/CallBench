import { z } from "zod";

export const NoteEntrySchema = z.object({
  text: z.string(),
  hold_reason: z.string().optional(),
  updated_at: z.string(),
});
export type NoteEntry = z.infer<typeof NoteEntrySchema>;

export const NotesDocumentSchema = z.object({
  schema_version: z.literal(1),
  run_fingerprint: z.string().min(1),
  notes: z.record(z.string(), NoteEntrySchema),
});
export type NotesDocument = z.infer<typeof NotesDocumentSchema>;

export const NOTES_STORAGE_PREFIX = "callbench:notes:v1:";

export function notesStorageKey(runFingerprint: string): string {
  return `${NOTES_STORAGE_PREFIX}${runFingerprint}`;
}

export function attemptNoteKey(attemptId: string): string {
  return `attempt:${attemptId}`;
}

export function findingNoteKey(attemptId: string, ruleId: string): string {
  return `finding:${attemptId}:${ruleId}`;
}

export function claimNoteKey(attemptId: string, claimId: string): string {
  return `claim:${attemptId}:${claimId}`;
}

export function emptyNotesDocument(runFingerprint: string): NotesDocument {
  return { schema_version: 1, run_fingerprint: runFingerprint, notes: {} };
}

function defaultStorage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return null;
    }
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadNotes(
  runFingerprint: string,
  storage: Storage | null = defaultStorage(),
): NotesDocument {
  if (!storage) {
    return emptyNotesDocument(runFingerprint);
  }
  try {
    const raw = storage.getItem(notesStorageKey(runFingerprint));
    if (!raw) {
      return emptyNotesDocument(runFingerprint);
    }
    const parsed = NotesDocumentSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.run_fingerprint !== runFingerprint) {
      return emptyNotesDocument(runFingerprint);
    }
    return parsed.data;
  } catch {
    return emptyNotesDocument(runFingerprint);
  }
}

export function saveNotes(
  document: NotesDocument,
  storage: Storage | null = defaultStorage(),
): boolean {
  if (!storage) {
    return false;
  }
  try {
    storage.setItem(notesStorageKey(document.run_fingerprint), JSON.stringify(document));
    return true;
  } catch {
    // Quota exceeded or storage disabled: keep in-memory state graceful.
    return false;
  }
}

export function setNote(
  document: NotesDocument,
  key: string,
  patch: { text?: string; hold_reason?: string },
  now: string = new Date().toISOString(),
): NotesDocument {
  const existing = document.notes[key];
  const nextEntry: NoteEntry = {
    text: patch.text ?? existing?.text ?? "",
    updated_at: now,
  };
  const holdReason = patch.hold_reason ?? existing?.hold_reason;
  if (holdReason !== undefined) {
    nextEntry.hold_reason = holdReason;
  }
  const nextNotes: Record<string, NoteEntry> = { ...document.notes };
  const hasContent = nextEntry.text.trim().length > 0 || (nextEntry.hold_reason ?? "").trim().length > 0;
  if (!hasContent) {
    delete nextNotes[key];
  } else {
    nextNotes[key] = nextEntry;
  }
  return { ...document, notes: nextNotes };
}

export function removeNote(document: NotesDocument, key: string): NotesDocument {
  const nextNotes = { ...document.notes };
  delete nextNotes[key];
  return { ...document, notes: nextNotes };
}

export function countNotesForAttempts(document: NotesDocument, attemptIds: string[]): number {
  let count = 0;
  for (const key of Object.keys(document.notes)) {
    for (const attemptId of attemptIds) {
      if (
        key === `attempt:${attemptId}` ||
        key.startsWith(`finding:${attemptId}:`) ||
        key.startsWith(`claim:${attemptId}:`)
      ) {
        count += 1;
        break;
      }
    }
  }
  return count;
}

export function exportNotes(document: NotesDocument): string {
  return `${JSON.stringify(NotesDocumentSchema.parse(document), null, 2)}\n`;
}

export interface NotesImportResult {
  ok: boolean;
  document?: NotesDocument;
  error?: string;
}

export function importNotes(
  text: string,
  expectedFingerprint: string,
): NotesImportResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON: ${err instanceof Error ? err.message : "could not parse input"}`,
    };
  }
  const parsed = NotesDocumentSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return { ok: false, error: `Notes schema validation failed: ${detail}` };
  }
  if (parsed.data.run_fingerprint !== expectedFingerprint) {
    return {
      ok: false,
      error: `Notes belong to run fingerprint ${parsed.data.run_fingerprint}, not the loaded run ${expectedFingerprint}.`,
    };
  }
  return { ok: true, document: parsed.data };
}
