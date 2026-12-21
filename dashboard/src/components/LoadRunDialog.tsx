import { useRef, useState } from "react";
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Typography,
} from "@mui/material";
import FolderOpenRoundedIcon from "@mui/icons-material/FolderOpenRounded";
import UploadFileRoundedIcon from "@mui/icons-material/UploadFileRounded";
import { FONT_MONO } from "@/theme/themePrimitives";

export interface LoadRunDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onLoadFiles: (files: File[]) => void;
}

const visuallyHidden = {
  position: "absolute",
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clip: "rect(0, 0, 0, 0)",
  whiteSpace: "nowrap",
  border: 0,
} as const;

export function LoadRunDialog({ open, onOpenChange, onLoadFiles }: LoadRunDialogProps) {
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const setFolderInput = (node: HTMLInputElement | null) => {
    folderInputRef.current = node;
    if (node) {
      node.setAttribute("webkitdirectory", "");
      node.setAttribute("directory", "");
    }
  };

  const submitFiles = (files: FileList | File[] | null) => {
    if (!files) return;
    const list = Array.from(files);
    if (list.length === 0) return;
    onLoadFiles(list);
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onClose={() => onOpenChange(false)}
      aria-labelledby="load-run-dialog-title"
      aria-describedby="load-run-dialog-description"
      slotProps={{ paper: { sx: { width: "100%", maxWidth: 560, mx: 2 } } }}
    >
      <DialogTitle id="load-run-dialog-title">Load local CallBench run</DialogTitle>
      <DialogContent>
        <DialogContentText id="load-run-dialog-description" sx={{ mb: 1.5 }}>
          Reads <span style={{ fontFamily: FONT_MONO }}>run.json</span>,{" "}
          <span style={{ fontFamily: FONT_MONO }}>traces/</span>,{" "}
          <span style={{ fontFamily: FONT_MONO }}>findings/</span>,{" "}
          <span style={{ fontFamily: FONT_MONO }}>claims/</span>, and{" "}
          <span style={{ fontFamily: FONT_MONO }}>audits/</span> entirely in your browser. Nothing is
          uploaded to any server.
        </DialogContentText>

        <Box sx={{ display: "grid", gap: 1.5 }}>
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
            <Button
              type="button"
              variant="contained"
              size="small"
              startIcon={<FolderOpenRoundedIcon aria-hidden="true" />}
              onClick={() => folderInputRef.current?.click()}
            >
              Choose folder
            </Button>
            <Button
              type="button"
              variant="outlined"
              size="small"
              startIcon={<UploadFileRoundedIcon aria-hidden="true" />}
              onClick={() => filesInputRef.current?.click()}
            >
              Choose JSON files
            </Button>
          </Box>

          <input
            ref={setFolderInput}
            type="file"
            multiple
            accept=".json,application/json"
            aria-label="Choose run folder"
            tabIndex={-1}
            style={visuallyHidden}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              submitFiles(files);
            }}
          />
          <input
            ref={filesInputRef}
            type="file"
            multiple
            accept=".json,application/json"
            aria-label="Choose JSON artifact files"
            tabIndex={-1}
            style={visuallyHidden}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              submitFiles(files);
            }}
          />

          <Box
            role="region"
            aria-label="Drop JSON artifacts"
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              submitFiles(event.dataTransfer.files);
            }}
            sx={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 1,
              px: 2,
              py: 3,
              textAlign: "center",
              borderRadius: "8px",
              border: "1px dashed",
              borderColor: dragging ? "var(--cb-palette-focusRing-main)" : "var(--cb-palette-divider)",
              backgroundColor: dragging
                ? "var(--cb-palette-prov-scripted-bg)"
                : "var(--cb-palette-surfaceSubtle-main)",
              transition: "border-color 120ms ease, background-color 120ms ease",
            }}
          >
            <UploadFileRoundedIcon
              aria-hidden="true"
              sx={{ fontSize: 22, color: "var(--cb-palette-text-secondary)" }}
            />
            <Typography variant="body2" sx={{ fontWeight: 600 }}>
              Drag and drop JSON artifacts here
            </Typography>
            <Typography variant="caption" color="text.secondary">
              Multi-file fallback works everywhere, including mobile browsers where{" "}
              <span style={{ fontFamily: FONT_MONO }}>webkitdirectory</span> is restricted. A folder
              picker expects <span style={{ fontFamily: FONT_MONO }}>run.json</span> beside{" "}
              <span style={{ fontFamily: FONT_MONO }}>traces/</span>,{" "}
              <span style={{ fontFamily: FONT_MONO }}>findings/</span>,{" "}
              <span style={{ fontFamily: FONT_MONO }}>claims/</span>, and{" "}
              <span style={{ fontFamily: FONT_MONO }}>audits/</span>.
            </Typography>
          </Box>
        </Box>
      </DialogContent>
      <DialogActions>
        <Button type="button" variant="outlined" size="small" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
      </DialogActions>
    </Dialog>
  );
}
