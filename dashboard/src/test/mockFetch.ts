import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { vi } from "vitest";

export interface DiskFetchOptions {
  firstSampleId?: string;
  delayGate?: Promise<void>;
  replaceRunJson?: (
    sampleId: string,
    realRunJson: Record<string, unknown>,
  ) => { ok: boolean; status?: number; text: string };
}

function textResponse(ok: boolean, status: number, text: string): Response {
  return {
    ok,
    status,
    text: async () => text,
  } as Response;
}

export function installDiskFetchMock(options: DiskFetchOptions = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    if (options.delayGate) {
      await options.delayGate;
    }
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const pathPart = rawUrl.startsWith("http")
      ? new URL(rawUrl).pathname
      : rawUrl.replace(/^\.?\//, "");
    const clean = pathPart.replace(/^\/+/, "");

    if (clean === "samples/index.json") {
      let text = readFileSync(
        path.resolve(process.cwd(), "public", "samples", "index.json"),
        "utf-8",
      );
      if (options.firstSampleId) {
        const parsed = JSON.parse(text) as {
          schema_version: number;
          samples: Array<{ id: string }>;
        };
        parsed.samples.sort((left, right) => {
          if (left.id === options.firstSampleId) return -1;
          if (right.id === options.firstSampleId) return 1;
          return 0;
        });
        text = JSON.stringify(parsed);
      }
      return textResponse(true, 200, text);
    }

    const diskPath = path.resolve(process.cwd(), "public", clean);
    if (!existsSync(diskPath)) {
      return textResponse(false, 404, "Not found");
    }
    let text = readFileSync(diskPath, "utf-8");
    if (options.replaceRunJson && clean.endsWith("/run.json")) {
      const sampleId = clean.split("/")[1] ?? "";
      const real = JSON.parse(text) as Record<string, unknown>;
      const replaced = options.replaceRunJson(sampleId, real);
      return textResponse(replaced.ok, replaced.status ?? (replaced.ok ? 200 : 500), replaced.text);
    }
    return textResponse(true, 200, text);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
