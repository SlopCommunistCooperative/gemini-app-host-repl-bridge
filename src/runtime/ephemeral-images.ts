import crypto from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";

export interface EphemeralImageStoreOptions {
  ttlMs?: number;
  maxEntries?: number;
  maxTotalBytes?: number;
  now?: () => number;
}

export interface StoredEphemeralImageMeta {
  id: string;
  expiresAt: number;
  ttlSec: number;
}

export interface EphemeralImageEntry {
  buffer: Buffer;
  mimeType: string;
}

interface InternalEntry extends EphemeralImageEntry {
  expiresAt: number;
}

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 32;
const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const VALID_ID_RE = /^[A-Za-z0-9_-]{32,128}\.[a-z0-9]{1,8}$/;

function mimeTypeToExtension(mimeType: string): string {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (normalized) {
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/bmp":
    case "image/x-ms-bmp":
      return "bmp";
    case "image/svg+xml":
      return "svg";
    default:
      return "bin";
  }
}

export class EphemeralImageStore {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, InternalEntry>();
  private totalBytes = 0;

  constructor(opts?: EphemeralImageStoreOptions) {
    this.ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = opts?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxTotalBytes = opts?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.now = opts?.now ?? (() => Date.now());
  }

  get size(): number {
    this.pruneExpired();
    return this.entries.size;
  }

  get bytes(): number {
    this.pruneExpired();
    return this.totalBytes;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  private pruneExpired(): void {
    const current = this.now();
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= current) {
        this.entries.delete(id);
        this.totalBytes -= entry.buffer.length;
      }
    }
  }

  put(data: Buffer, mimeType: string): StoredEphemeralImageMeta {
    this.pruneExpired();

    while (
      this.entries.size > 0 &&
      (this.entries.size >= this.maxEntries || this.totalBytes + data.length > this.maxTotalBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.totalBytes -= oldest.buffer.length;
      }
    }

    const token = crypto.randomBytes(32).toString("base64url");
    const ext = mimeTypeToExtension(mimeType);
    const id = `${token}.${ext}`;
    const expiresAt = this.now() + this.ttlMs;
    const ttlSec = Math.max(1, Math.ceil(this.ttlMs / 1000));

    this.entries.set(id, { buffer: data, mimeType, expiresAt });
    this.totalBytes += data.length;

    return { id, expiresAt, ttlSec };
  }

  get(id: string): EphemeralImageEntry | null {
    if (!VALID_ID_RE.test(id)) {
      return null;
    }
    const entry = this.entries.get(id);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(id);
      this.totalBytes -= entry.buffer.length;
      return null;
    }
    return { buffer: entry.buffer, mimeType: entry.mimeType };
  }
}

export function attachEphemeralImageUrls(
  result: CallToolResult,
  store: EphemeralImageStore,
  publicUrl: string,
): CallToolResult {
  const normalizedBase = publicUrl.trim().replace(/\/+$/, "");
  if (!normalizedBase || !Array.isArray(result.content) || result.content.length === 0) {
    return result;
  }

  const urls: string[] = [];
  let ttlSec = 0;

  for (const item of result.content) {
    if (
      item &&
      item.type === "image" &&
      typeof item.data === "string" &&
      item.data.length > 0 &&
      typeof item.mimeType === "string" &&
      item.mimeType.length > 0
    ) {
      const buf = Buffer.from(item.data, "base64");
      const stored = store.put(buf, item.mimeType);
      urls.push(`${normalizedBase}/ephemeral-image/${stored.id}`);
      ttlSec = stored.ttlSec;
    }
  }

  if (urls.length === 0) {
    return result;
  }

  const extraFields: Record<string, unknown> = {
    download_url: urls[0],
    ...(urls.length > 1 ? { download_urls: urls } : {}),
    download_url_expires_in_sec: ttlSec,
  };

  const nextContent = [...result.content];
  const firstTextIdx = nextContent.findIndex((item) => item?.type === "text");
  let merged = false;

  if (firstTextIdx !== -1) {
    const textItem = nextContent[firstTextIdx];
    if (textItem && textItem.type === "text") {
      try {
        const parsed = JSON.parse(textItem.text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          nextContent[firstTextIdx] = {
            ...textItem,
            text: JSON.stringify(
              { ...(parsed as Record<string, unknown>), ...extraFields },
              null,
              2,
            ),
          };
          merged = true;
        }
      } catch {
        // Not a JSON object; fall through to append a small JSON text block.
      }
    }
  }

  if (!merged) {
    nextContent.push({
      type: "text",
      text: JSON.stringify(extraFields, null, 2),
    });
  }

  return {
    ...result,
    content: nextContent,
  };
}

export function createEphemeralImageRoutes(store: EphemeralImageStore): Hono {
  const app = new Hono();

  app.get("/ephemeral-image/:id", (c) => {
    const id = c.req.param("id");
    const entry = store.get(id);
    if (!entry) {
      return c.json({ ok: false, error: "Image not found or expired." }, 404);
    }
    return c.body(new Uint8Array(entry.buffer), 200, {
      "Content-Type": entry.mimeType,
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    });
  });

  return app;
}
