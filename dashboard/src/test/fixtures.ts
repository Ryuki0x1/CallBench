import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { parseArtifactFiles, type LoadedRun, type RawArtifactFile } from "@/lib/reader";

export function sampleDir(sampleId: string): string {
  return path.resolve(process.cwd(), "public", "samples", sampleId);
}

function collectFiles(root: string, relative = ""): string[] {
  const dir = path.join(root, relative);
  const rows: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const rel = relative ? `${relative}/${entry}` : entry;
    const full = path.join(root, rel);
    if (statSync(full).isDirectory()) {
      rows.push(...collectFiles(root, rel));
    } else if (entry.toLowerCase().endsWith(".json")) {
      rows.push(rel);
    }
  }
  return rows;
}

export function loadSampleRawFiles(sampleId: string): RawArtifactFile[] {
  const root = sampleDir(sampleId);
  return collectFiles(root).map((relative) => ({
    path: relative,
    text: readFileSync(path.join(root, relative), "utf-8"),
  }));
}

export function loadSampleRun(sampleId: string): LoadedRun {
  const result = parseArtifactFiles(loadSampleRawFiles(sampleId), {
    kind: "sample",
    label: sampleId,
    sampleId,
  });
  if (!result.ok || !result.run) {
    throw new Error(`sample ${sampleId} failed to load: ${JSON.stringify(result.issues, null, 2)}`);
  }
  return result.run;
}

export function publicFileExists(relativePath: string): boolean {
  return existsSync(path.resolve(process.cwd(), "public", relativePath));
}

export function readPublicFile(relativePath: string): string {
  return readFileSync(path.resolve(process.cwd(), "public", relativePath), "utf-8");
}

export function mutateRawFile(
  files: RawArtifactFile[],
  pathToMutate: string,
  mutate: (value: unknown) => unknown,
): RawArtifactFile[] {
  return files.map((file) => {
    if (file.path !== pathToMutate) return file;
    const parsed: unknown = JSON.parse(file.text);
    return { path: file.path, text: JSON.stringify(mutate(parsed), null, 2) };
  });
}

export function removeRawFile(files: RawArtifactFile[], pathToRemove: string): RawArtifactFile[] {
  return files.filter((file) => file.path !== pathToRemove);
}
