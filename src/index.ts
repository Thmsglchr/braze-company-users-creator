import path from "node:path";
import { fileURLToPath } from "node:url";

import express from "express";
import multer from "multer";
import pLimit from "p-limit";

import { BrazeApiError, BrazeScimClient, formatBrazeError } from "./braze.js";
import { parseUsersCsv } from "./csv.js";
import type { RowImportResult } from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const port = 3000;
const IMPORT_CONCURRENCY = 5;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

function readTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeScimToken(rawValue: string): string {
  return rawValue
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/^bearer\s+/i, "")
    .trim();
}

function normalizeRequestOrigin(rawValue: string): string {
  return rawValue
    .trim()
    .replace(/^["']|["']$/g, "")
    .trim();
}

function normalizeScimBaseUrl(rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return null;
  }

  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    return null;
  }

  const pathWithoutTrailingSlash = url.pathname.replace(/\/+$/g, "");
  if (!pathWithoutTrailingSlash || pathWithoutTrailingSlash === "/") {
    url.pathname = "/scim/v2/";
    return url.toString();
  }

  if (/\/scim\/v\d+$/i.test(pathWithoutTrailingSlash)) {
    url.pathname = `${pathWithoutTrailingSlash}/`;
    return url.toString();
  }

  if (/\/scim$/i.test(pathWithoutTrailingSlash)) {
    url.pathname = `${pathWithoutTrailingSlash}/v2/`;
    return url.toString();
  }

  url.pathname = `${pathWithoutTrailingSlash}/scim/v2/`;
  return url.toString();
}

function resolveBrazeConfig(body: Record<string, unknown>):
  | { scimBaseUrl: string; scimToken: string; requestOrigin: string }
  | { error: string } {
  const inputScimBaseUrl = readTrimmedString(body.restEndpoint);
  const inputScimToken = normalizeScimToken(readTrimmedString(body.apiKey));
  const rawInputRequestOrigin = readTrimmedString(body.requestOrigin);

  const rawScimBaseUrl = inputScimBaseUrl;
  const scimToken = inputScimToken;
  const rawRequestOrigin = rawInputRequestOrigin;

  if (!rawScimBaseUrl || !scimToken) {
    return {
      error:
        "Missing Braze configuration. Provide SCIM token and REST endpoint in the form.",
    };
  }

  if (!rawRequestOrigin) {
    return {
      error:
        "Missing SCIM request origin. Provide Service origin (X-Request-Origin) in the form.",
    };
  }

  const requestOrigin = normalizeRequestOrigin(rawRequestOrigin);
  if (!requestOrigin) {
    return {
      error:
        "Invalid service origin. Provide the exact same value configured in Braze SCIM settings.",
    };
  }

  const scimBaseUrl = normalizeScimBaseUrl(rawScimBaseUrl);
  if (!scimBaseUrl) {
    return {
      error: "Invalid REST endpoint. Please provide a valid URL (example: https://rest.iad-01.braze.com).",
    };
  }

  return { scimBaseUrl, scimToken, requestOrigin };
}

app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/api/import", upload.single("file"), async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const config = resolveBrazeConfig(body);
  if ("error" in config) {
    res.status(400).json({ error: config.error });
    return;
  }

  if (!req.file) {
    res.status(400).json({ error: "No CSV file uploaded." });
    return;
  }

  const dryRun = String(body.dryRun ?? "false").toLowerCase() === "true";
  const concurrency = IMPORT_CONCURRENCY;

  const csvText = req.file.buffer.toString("utf8");
  let parsed: ReturnType<typeof parseUsersCsv>;

  try {
    parsed = parseUsersCsv(csvText);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid CSV file.";
    res.status(400).json({ error: `CSV parsing failed: ${message}` });
    return;
  }

  if (parsed.errors.length > 0) {
    res.status(400).json({
      error: "CSV validation failed.",
      validationErrors: parsed.errors,
    });
    return;
  }

  const rows = parsed.rows;

  const client = new BrazeScimClient({
    baseUrl: config.scimBaseUrl,
    token: config.scimToken,
    requestOrigin: config.requestOrigin,
  });
  const limit = pLimit(concurrency);

  const tasks = rows.map((row) =>
    limit(async (): Promise<RowImportResult> => {
      try {
        const result = await client.syncUser(row, dryRun);
        return {
          rowNumber: row.rowNumber,
          email: row.email,
          status: result.status,
          message: result.message,
        };
      } catch (error) {
        const message =
          error instanceof BrazeApiError && (error.status === 401 || error.status === 403)
            ? `Unauthorized (401). Check SCIM token, endpoint region, and exact Service origin. Using endpoint: ${config.scimBaseUrl} | X-Request-Origin: ${config.requestOrigin}`
            : formatBrazeError(error);
        return {
          rowNumber: row.rowNumber,
          email: row.email,
          status: "failed",
          message,
        };
      }
    }),
  );

  const results = (await Promise.all(tasks)).sort((a, b) => a.rowNumber - b.rowNumber);

  const summary = results.reduce(
    (acc, result) => {
      acc[result.status] += 1;
      return acc;
    },
    { created: 0, updated: 0, dry_run: 0, failed: 0 },
  );

  res.json({
    dryRun,
    concurrency,
    totalRows: rows.length,
    summary,
    results,
  });
});

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (error instanceof multer.MulterError) {
    res.status(400).json({ error: `Upload error: ${error.message}` });
    return;
  }

  const message = error instanceof Error ? error.message : "Unexpected server error.";
  res.status(500).json({ error: message });
});

app.listen(port, () => {
  // Intentionally concise startup message for local usage.
  console.log(`Braze sandbox user creator listening on http://localhost:${port}`);
});
