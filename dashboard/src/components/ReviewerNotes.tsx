import { useState } from "react";
import {
  Box,
  Button,
  Chip,
  Dialog,
  DialogContent,
  DialogContentText,
  DialogTitle,
  IconButton,
  TextField,
  Typography,
} from "@mui/material";
import CloseRoundedIcon from "@mui/icons-material/CloseRounded";
import DownloadRoundedIcon from "@mui/icons-material/DownloadRounded";
import UploadFileRoundedIcon from "@mui/icons-material/UploadFileRounded";
import DataObjectRoundedIcon from "@mui/icons-material/DataObjectRounded";
import { sanitizeDomId } from "@/lib/evidence";
import {
  attemptNoteKey,
  exportNotes,
  importNotes,
  setNote,
  type NotesDocument,
} from "@/lib/notes";
import type { Verdict } from "@/lib/schemas";
import { FONT_MONO } from "@/theme/themePrimitives";

export interface EntityNoteFieldProps {
  label: string;
  noteKey: string;
  notes: NotesDocument;
  onNotesChange: (doc: NotesDocument) => void;
}

export function EntityNoteField({
  label,
  noteKey,
  notes,
  onNotesChange,
}: EntityNoteFieldProps) {
  const value = notes.notes[noteKey]?.text ?? "";
  const id = `entity-note-${sanitizeDomId(noteKey)}`;
  return (
    <Box sx={{ mt: 1.25 }}>
      <TextField
        id={id}
        label={label}
        size="small"
        fullWidth
        multiline
        minRows={2}
        value={value}
        onChange={(event) =>
          onNotesChange(setNote(notes, noteKey, { text: event.currentTarget.value }))
        }
        placeholder="Local note for this item (stored in localStorage only)"
        sx={{ "& .MuiInputBase-input": { fontSize: "0.8125rem" } }}
      />
    </Box>
  );
}

export interface ReviewerNotesProps {
  attemptId: string;
  verdict: Verdict | null;
  isReview: boolean;
  notes: NotesDocument;
  onNotesChange: (doc: NotesDocument) => void;
  storageWarning: string | null;
}

export function ReviewerNotes({
  attemptId,
  verdict,
  isReview,
  notes,
  onNotesChange,
  storageWarning,
}: ReviewerNotesProps) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<"export" | "import">("export");
  const [importText, setImportText] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);

  const attemptKey = attemptNoteKey(attemptId);
  const existing = notes.notes[attemptKey];
  const attemptText = existing?.text ?? "";
  const holdReason = existing?.hold_reason ?? "";
  const attemptIdSafe = sanitizeDomId(attemptId);
  const exportedJson = exportNotes(notes);

  const openDialog = (mode: "export" | "import") => {
    setDialogMode(mode);
    setImportError(null);
    setImportStatus(null);
    setExportStatus(null);
    setDialogOpen(true);
  };

  const handleDownload = () => {
    try {
      if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
        setExportStatus("Download is not available here; copy the JSON text manually.");
        return;
      }
      const blob = new Blob([exportedJson], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `callbench-notes-${notes.run_fingerprint}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setExportStatus("Download started.");
    } catch {
      setExportStatus("Download is not available here; copy the JSON text manually.");
    }
  };

  const handleApplyImport = () => {
    const result = importNotes(importText, notes.run_fingerprint);
    if (!result.ok || !result.document) {
      setImportError(result.error ?? "Could not import notes.");
      setImportStatus(null);
      return;
    }
    onNotesChange(result.document);
    setImportError(null);
    setImportStatus("Notes imported successfully. Existing notes were replaced.");
  };

  return (
    <Box
      component="section"
      aria-label="Reviewer notes"
      sx={{
        borderRadius: "8px",
        border: "1px solid var(--cb-palette-divider)",
        backgroundColor: "var(--cb-palette-background-paper)",
        p: 2,
        minWidth: 0,
      }}
    >
      <Box
        sx={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 1.5,
        }}
      >
        <Box sx={{ minWidth: 0 }}>
          <Typography component="h3" variant="subtitle1" sx={{ fontWeight: 600 }}>
            Reviewer notes
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ mt: 0.25, display: "block" }}>
            Notes do not modify evaluator verdicts. Stored locally under{" "}
            <Box
              component="span"
              sx={{ fontFamily: FONT_MONO, overflowWrap: "anywhere" }}
            >
              callbench:notes:v1:{notes.run_fingerprint}
            </Box>
            .
          </Typography>
        </Box>
        <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
          <Button
            type="button"
            variant="outlined"
            size="small"
            startIcon={<DownloadRoundedIcon aria-hidden="true" />}
            onClick={() => openDialog("export")}
          >
            Export Notes JSON
          </Button>
          <Button
            type="button"
            variant="outlined"
            size="small"
            startIcon={<UploadFileRoundedIcon aria-hidden="true" />}
            onClick={() => openDialog("import")}
          >
            Import Notes JSON
          </Button>
        </Box>
      </Box>

      {storageWarning ? (
        <Box
          role="status"
          sx={{
            mt: 1.5,
            px: 1.5,
            py: 1,
            borderRadius: "6px",
            border: "1px solid",
            color: "var(--cb-palette-review-main)",
            backgroundColor: "var(--cb-palette-review-bg)",
            borderColor: "rgb(var(--cb-palette-review-mainChannel) / 0.4)",
            fontSize: "0.75rem",
          }}
        >
          {storageWarning}
        </Box>
      ) : null}

      <Box sx={{ mt: 2, display: "grid", gap: 2 }}>
        <Box sx={{ display: "grid", gap: 0.75 }}>
          <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
            <Typography
              component="label"
              htmlFor={`attempt-note-${attemptIdSafe}`}
              variant="body2"
              sx={{ fontWeight: 600 }}
            >
              Attempt reviewer note
            </Typography>
            <Box
              component="span"
              sx={{ fontFamily: FONT_MONO, fontSize: "0.6875rem", color: "text.secondary" }}
            >
              attempt:{attemptId}
            </Box>
            {verdict ? (
              <Chip
                label={`verdict ${verdict}`}
                size="small"
                sx={{ fontFamily: FONT_MONO, fontSize: "0.625rem" }}
              />
            ) : null}
          </Box>
          <TextField
            id={`attempt-note-${attemptIdSafe}`}
            multiline
            minRows={2}
            size="small"
            fullWidth
            value={attemptText}
            onChange={(event) =>
              onNotesChange(setNote(notes, attemptKey, { text: event.currentTarget.value }))
            }
            placeholder="Reviewer annotation for this attempt (local only; never changes findings or gate)"
            sx={{ "& .MuiInputBase-input": { fontSize: "0.8125rem" } }}
          />
        </Box>

        <Box sx={{ display: "grid", gap: 0.75 }}>
          <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
            <Typography
              component="label"
              htmlFor={`hold-reason-${attemptIdSafe}`}
              variant="body2"
              sx={{ fontWeight: 600 }}
            >
              Review hold reason
            </Typography>
            {isReview ? (
              <Chip
                label="required guidance for Review"
                size="small"
                sx={{
                  color: "var(--cb-palette-review-main)",
                  backgroundColor: "var(--cb-palette-review-bg)",
                  borderColor: "rgb(var(--cb-palette-review-mainChannel) / 0.4)",
                }}
              />
            ) : (
              <Typography variant="caption" color="text.secondary">
                optional unless the evaluator verdict is Review
              </Typography>
            )}
          </Box>
          <TextField
            id={`hold-reason-${attemptIdSafe}`}
            multiline
            minRows={2}
            size="small"
            fullWidth
            value={holdReason}
            slotProps={{
              htmlInput: {
                "aria-required": isReview ? "true" : undefined,
              },
            }}
            onChange={(event) =>
              onNotesChange(
                setNote(notes, attemptKey, { hold_reason: event.currentTarget.value }),
              )
            }
            placeholder="Explain what evidence is missing or what a reviewer must triage before clearance"
            sx={{ "& .MuiInputBase-input": { fontSize: "0.8125rem" } }}
          />
          {isReview && holdReason.trim().length === 0 ? (
            <Typography variant="caption" sx={{ color: "var(--cb-palette-review-main)" }}>
              Hold reason is empty. Review verdicts stay held until a reviewer records why and the
              missing evidence is resolved.
            </Typography>
          ) : null}
        </Box>
      </Box>

      <Dialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        aria-labelledby="reviewer-notes-dialog-title"
        aria-describedby="reviewer-notes-dialog-description"
        slotProps={{ paper: { sx: { width: "100%", maxWidth: 640, mx: 2 } } }}
      >
        <DialogTitle
          id="reviewer-notes-dialog-title"
          sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 2 }}
        >
          <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 1 }}>
            <DataObjectRoundedIcon aria-hidden="true" sx={{ fontSize: 18 }} />
            {dialogMode === "export"
              ? "Export reviewer notes JSON"
              : "Import reviewer notes JSON"}
          </Box>
          <IconButton
            type="button"
            size="small"
            aria-label="Close"
            onClick={() => setDialogOpen(false)}
            sx={{ mr: -0.75 }}
          >
            <CloseRoundedIcon fontSize="small" aria-hidden="true" />
          </IconButton>
        </DialogTitle>
        <DialogContent>
          <DialogContentText id="reviewer-notes-dialog-description" sx={{ mb: 2 }}>
            Versioned schema 1 notes for run fingerprint{" "}
            <Box component="span" sx={{ fontFamily: FONT_MONO, overflowWrap: "anywhere" }}>
              {notes.run_fingerprint}
            </Box>
            . Importing notes never changes evaluator verdicts, findings, or gate status.
          </DialogContentText>

          <Box sx={{ display: "grid", gap: 2 }}>
            <Box
              component="section"
              aria-label="Export notes JSON section"
              sx={{ display: "grid", gap: 1 }}
            >
              <TextField
                id="notes-export-json"
                label="Exported notes JSON"
                multiline
                rows={7}
                size="small"
                fullWidth
                value={exportedJson}
                slotProps={{ htmlInput: { readOnly: true } }}
                sx={{
                  "& .MuiInputBase-input": {
                    fontFamily: FONT_MONO,
                    fontSize: "0.75rem",
                    lineHeight: 1.5,
                  },
                }}
              />
              <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
                <Button
                  type="button"
                  variant="outlined"
                  size="small"
                  startIcon={<DownloadRoundedIcon aria-hidden="true" />}
                  onClick={handleDownload}
                >
                  Download .json
                </Button>
                {exportStatus ? (
                  <Typography role="status" variant="caption" color="text.secondary">
                    {exportStatus}
                  </Typography>
                ) : null}
              </Box>
            </Box>

            <Box
              component="section"
              aria-label="Import notes JSON section"
              sx={{ display: "grid", gap: 1 }}
            >
              <TextField
                id="notes-import-json"
                label="Import notes JSON"
                multiline
                rows={7}
                size="small"
                fullWidth
                value={importText}
                onChange={(event) => setImportText(event.currentTarget.value)}
                placeholder='Paste exported notes JSON: {"schema_version": 1, "run_fingerprint": "...", "notes": {}}'
                sx={{
                  "& .MuiInputBase-input": {
                    fontFamily: FONT_MONO,
                    fontSize: "0.75rem",
                    lineHeight: 1.5,
                  },
                }}
              />
              <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
                <Button type="button" variant="contained" size="small" onClick={handleApplyImport}>
                  Apply import
                </Button>
                {importError ? (
                  <Typography
                    role="alert"
                    variant="caption"
                    sx={{ color: "var(--cb-palette-fail-main)" }}
                  >
                    {importError}
                  </Typography>
                ) : null}
                {importStatus ? (
                  <Typography
                    role="status"
                    variant="caption"
                    sx={{ color: "var(--cb-palette-pass-main)" }}
                  >
                    {importStatus}
                  </Typography>
                ) : null}
              </Box>
            </Box>
          </Box>
        </DialogContent>
      </Dialog>
    </Box>
  );
}
