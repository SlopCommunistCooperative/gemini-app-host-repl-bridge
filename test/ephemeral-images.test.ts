import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NodeRegistry } from "../src/hub/registry.js";
import { createMcpServer } from "../src/mcp/server.js";
import {
  attachEphemeralImageUrls,
  createEphemeralImageRoutes,
  EphemeralImageStore,
} from "../src/runtime/ephemeral-images.js";
import { JsReplRuntime } from "../src/runtime/js-repl.js";
import { ShellRuntime } from "../src/runtime/shell.js";

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

describe("EphemeralImageStore", () => {
  it("stores and retrieves images with MIME-mapped extensions", () => {
    const store = new EphemeralImageStore({ ttlMs: 60_000 });
    const png = store.put(PNG_BYTES, "image/png");
    const jpg = store.put(JPEG_BYTES, "image/jpeg");
    const webp = store.put(Buffer.from("webp"), "image/webp");
    const gif = store.put(Buffer.from("gif"), "image/gif");
    const bmp = store.put(Buffer.from("bmp"), "image/bmp");
    const svg = store.put(Buffer.from("<svg/>"), "image/svg+xml");
    const other = store.put(Buffer.from("raw"), "application/octet-stream");

    expect(png.id).toMatch(/^[A-Za-z0-9_-]{43}\.png$/);
    expect(png.ttlSec).toBe(60);
    expect(jpg.id.endsWith(".jpg")).toBe(true);
    expect(webp.id.endsWith(".webp")).toBe(true);
    expect(gif.id.endsWith(".gif")).toBe(true);
    expect(bmp.id.endsWith(".bmp")).toBe(true);
    expect(svg.id.endsWith(".svg")).toBe(true);
    expect(other.id.endsWith(".bin")).toBe(true);

    const fetched = store.get(png.id);
    expect(fetched).not.toBeNull();
    expect(fetched?.mimeType).toBe("image/png");
    expect(fetched?.buffer.equals(PNG_BYTES)).toBe(true);
  });

  it("expires entries after TTL", () => {
    let clock = 1_000_000;
    const store = new EphemeralImageStore({ ttlMs: 5_000, now: () => clock });
    const meta = store.put(PNG_BYTES, "image/png");
    expect(meta.expiresAt).toBe(1_005_000);
    expect(meta.ttlSec).toBe(5);
    expect(store.get(meta.id)).not.toBeNull();

    clock += 4_999;
    expect(store.get(meta.id)).not.toBeNull();

    clock += 1;
    expect(store.get(meta.id)).toBeNull();
    expect(store.size).toBe(0);
    expect(store.bytes).toBe(0);
  });

  it("evicts oldest entries when maxEntries is exceeded", () => {
    const store = new EphemeralImageStore({ maxEntries: 2 });
    const a = store.put(Buffer.from("a"), "image/png");
    const b = store.put(Buffer.from("b"), "image/png");
    const c = store.put(Buffer.from("c"), "image/png");

    expect(store.get(a.id)).toBeNull();
    expect(store.get(b.id)?.buffer.toString()).toBe("b");
    expect(store.get(c.id)?.buffer.toString()).toBe("c");
    expect(store.size).toBe(2);
  });

  it("evicts oldest entries when maxTotalBytes is exceeded", () => {
    const store = new EphemeralImageStore({ maxEntries: 10, maxTotalBytes: 10 });
    const a = store.put(Buffer.alloc(6, 1), "image/png");
    const b = store.put(Buffer.alloc(4, 2), "image/png");
    expect(store.size).toBe(2);
    expect(store.bytes).toBe(10);

    const c = store.put(Buffer.alloc(5, 3), "image/png");
    expect(store.get(a.id)).toBeNull();
    expect(store.get(b.id)).not.toBeNull();
    expect(store.get(c.id)).not.toBeNull();
    expect(store.bytes).toBe(9);
  });

  it("rejects invalid token formats", () => {
    const store = new EphemeralImageStore();
    store.put(PNG_BYTES, "image/png");

    expect(store.get("")).toBeNull();
    expect(store.get("short.png")).toBeNull();
    expect(store.get("../etc/passwd")).toBeNull();
    expect(store.get(`${"a".repeat(43)}`)).toBeNull();
    expect(store.get(`${"a".repeat(43)}.PNG`)).toBeNull();
    expect(store.get(`${"a".repeat(43)}.toolongext`)).toBeNull();
    expect(store.get(`${"a".repeat(43)}!.png`)).toBeNull();
  });
});

describe("attachEphemeralImageUrls", () => {
  it("merges download_url into single-image read_image result while preserving image block", () => {
    const store = new EphemeralImageStore({ ttlMs: 60_000 });
    const input: CallToolResult = {
      isError: false,
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: true, path: "/tmp/a.png", mimeType: "image/png", bytes: 16 }),
        },
        { type: "image", data: PNG_BYTES.toString("base64"), mimeType: "image/png" },
      ],
    };

    const output = attachEphemeralImageUrls(input, store, "https://hub.example.com/");
    expect(output.content).toHaveLength(2);
    expect(output.content[1]).toEqual(input.content[1]);

    const meta = JSON.parse((output.content[0] as { type: "text"; text: string }).text);
    expect(meta.ok).toBe(true);
    expect(meta.path).toBe("/tmp/a.png");
    expect(meta.download_url).toMatch(
      /^https:\/\/hub\.example\.com\/ephemeral-image\/[A-Za-z0-9_-]{43}\.png$/,
    );
    expect(meta.download_urls).toBeUndefined();
    expect(meta.download_url_expires_in_sec).toBe(60);

    const id = meta.download_url.split("/").pop() as string;
    expect(store.get(id)?.buffer.equals(PNG_BYTES)).toBe(true);
  });

  it("merges download_url and download_urls for multi-image js_eval result", () => {
    const store = new EphemeralImageStore({ ttlMs: 45_000 });
    const input: CallToolResult = {
      isError: false,
      content: [
        { type: "text", text: JSON.stringify({ ok: true, result: "done" }) },
        { type: "image", data: PNG_BYTES.toString("base64"), mimeType: "image/png" },
        { type: "image", data: JPEG_BYTES.toString("base64"), mimeType: "image/jpeg" },
      ],
    };

    const output = attachEphemeralImageUrls(input, store, "https://hub.example.com");
    expect(output.content).toHaveLength(3);
    expect(output.content[1]).toEqual(input.content[1]);
    expect(output.content[2]).toEqual(input.content[2]);

    const meta = JSON.parse((output.content[0] as { type: "text"; text: string }).text);
    expect(meta.download_urls).toHaveLength(2);
    expect(meta.download_url).toBe(meta.download_urls[0]);
    expect(meta.download_urls[0]).toMatch(/\.png$/);
    expect(meta.download_urls[1]).toMatch(/\.jpg$/);
    expect(meta.download_url_expires_in_sec).toBe(45);
  });

  it("appends a JSON text block when no JSON object text block exists", () => {
    const store = new EphemeralImageStore();
    const input: CallToolResult = {
      isError: false,
      content: [
        { type: "text", text: "plain text output" },
        { type: "image", data: PNG_BYTES.toString("base64"), mimeType: "image/png" },
      ],
    };

    const output = attachEphemeralImageUrls(input, store, "https://hub.example.com");
    expect(output.content).toHaveLength(3);
    expect(output.content[0]).toEqual({ type: "text", text: "plain text output" });
    const appended = JSON.parse((output.content[2] as { type: "text"; text: string }).text);
    expect(appended.download_url).toMatch(/^https:\/\/hub\.example\.com\/ephemeral-image\//);
    expect(appended.download_url_expires_in_sec).toBe(60);
  });

  it("returns non-image results or calls without publicUrl untouched", () => {
    const store = new EphemeralImageStore();
    const textOnly: CallToolResult = {
      isError: false,
      content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
    };
    expect(attachEphemeralImageUrls(textOnly, store, "https://hub.example.com")).toBe(textOnly);
    expect(store.size).toBe(0);

    const withImage: CallToolResult = {
      isError: false,
      content: [{ type: "image", data: PNG_BYTES.toString("base64"), mimeType: "image/png" }],
    };
    expect(attachEphemeralImageUrls(withImage, store, "")).toBe(withImage);
    expect(store.size).toBe(0);
  });
});

describe("GET /ephemeral-image/:id and central MCP wiring", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-ephemeral-img-"));
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves stored images with security headers and returns 404 for unknown/expired IDs", async () => {
    let clock = 2_000_000;
    const store = new EphemeralImageStore({ ttlMs: 10_000, now: () => clock });
    const app = createEphemeralImageRoutes(store);

    const stored = store.put(PNG_BYTES, "image/png");
    const res = await app.request(`https://hub.example.com/ephemeral-image/${stored.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("no-store, private");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.equals(PNG_BYTES)).toBe(true);

    // Unknown valid-looking token
    const miss = await app.request(`https://hub.example.com/ephemeral-image/${"A".repeat(43)}.png`);
    expect(miss.status).toBe(404);
    expect(await miss.json()).toEqual({ ok: false, error: "Image not found or expired." });

    // Invalid token format
    const invalid = await app.request("https://hub.example.com/ephemeral-image/bad-token");
    expect(invalid.status).toBe(404);
    expect(await invalid.json()).toEqual({ ok: false, error: "Image not found or expired." });

    // Expired token
    clock += 10_000;
    const expired = await app.request(`https://hub.example.com/ephemeral-image/${stored.id}`);
    expect(expired.status).toBe(404);
    expect(await expired.json()).toEqual({ ok: false, error: "Image not found or expired." });
  });

  it("injects download_url centrally for local read_image, js_eval emitImage, and remote hub dispatch", async () => {
    const imgPath = path.join(tmpDir, "capture.png");
    fs.writeFileSync(imgPath, PNG_BYTES);

    const store = new EphemeralImageStore({ ttlMs: 60_000 });
    const routes = createEphemeralImageRoutes(store);
    const shellRuntime = new ShellRuntime();
    const jsRepl = new JsReplRuntime();

    const stubRegistry = {
      enabled: true,
      localNodeId: "hk",
      defaultNodeId: "hk",
      resolveNodeId: (requested?: string) => requested || "hk",
      isLocalNode: (id: string) => id === "hk",
      listNodes: () => ({ default_node: "hk", nodes: [] }),
      dispatch: async (_nodeId: string, toolName: string): Promise<CallToolResult> => {
        if (toolName === "read_image") {
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: true,
                  path: "/sdcard/screen.jpg",
                  mimeType: "image/jpeg",
                  bytes: JPEG_BYTES.length,
                }),
              },
              { type: "image", data: JPEG_BYTES.toString("base64"), mimeType: "image/jpeg" },
            ],
          };
        }
        return { isError: false, content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
      },
    } as unknown as NodeRegistry;

    const server = createMcpServer({
      shellRuntime,
      jsRepl,
      nodeRegistry: stubRegistry,
      ephemeralImages: store,
      publicUrl: "https://hub.example.com",
    });

    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. Local read_image
      const localRes = (await client.callTool({
        name: "read_image",
        arguments: { path: imgPath },
      })) as CallToolResult;
      expect(localRes.isError).toBe(false);
      expect(localRes.content).toHaveLength(2);
      expect(localRes.content[1].type).toBe("image");
      const localMeta = JSON.parse((localRes.content[0] as { type: "text"; text: string }).text);
      expect(localMeta.download_url).toMatch(
        /^https:\/\/hub\.example\.com\/ephemeral-image\/.+\.png$/,
      );
      const localHttp = await routes.request(localMeta.download_url);
      expect(localHttp.status).toBe(200);
      expect(Buffer.from(await localHttp.arrayBuffer()).equals(PNG_BYTES)).toBe(true);

      // 2. Local js_eval emitImage()
      const evalRes = (await client.callTool({
        name: "js_eval",
        arguments: {
          session_id: "ephemeral-img-test",
          code: `emitImage(${JSON.stringify(imgPath)}); "emitted"`,
        },
      })) as CallToolResult;
      expect(evalRes.isError).toBe(false);
      const evalMeta = JSON.parse((evalRes.content[0] as { type: "text"; text: string }).text);
      expect(evalMeta.download_url).toMatch(
        /^https:\/\/hub\.example\.com\/ephemeral-image\/.+\.png$/,
      );
      const evalHttp = await routes.request(evalMeta.download_url);
      expect(evalHttp.status).toBe(200);
      expect(Buffer.from(await evalHttp.arrayBuffer()).equals(PNG_BYTES)).toBe(true);

      // 3. Remote node read_image via hubRegistry.dispatch
      const remoteRes = (await client.callTool({
        name: "read_image",
        arguments: { node: "mi17pm", path: "/sdcard/screen.jpg" },
      })) as CallToolResult;
      expect(remoteRes.isError).toBe(false);
      expect(remoteRes.content).toHaveLength(2);
      const remoteMeta = JSON.parse((remoteRes.content[0] as { type: "text"; text: string }).text);
      expect(remoteMeta.download_url).toMatch(
        /^https:\/\/hub\.example\.com\/ephemeral-image\/.+\.jpg$/,
      );
      const remoteHttp = await routes.request(remoteMeta.download_url);
      expect(remoteHttp.status).toBe(200);
      expect(remoteHttp.headers.get("content-type")).toBe("image/jpeg");
      expect(Buffer.from(await remoteHttp.arrayBuffer()).equals(JPEG_BYTES)).toBe(true);
    } finally {
      await Promise.all([client.close(), server.close()]);
      shellRuntime.cleanupAll();
    }
  });

  it("supports shell_exec attach_image_path for local, remote, and missing files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-attach-"));
    const imgPath = path.join(tmpDir, "snap.png");
    fs.writeFileSync(imgPath, PNG_BYTES);
    const store = new EphemeralImageStore({ ttlMs: 60_000 });
    const routes = createEphemeralImageRoutes(store);
    const shellRuntime = new ShellRuntime();
    const jsRepl = new JsReplRuntime();

    const dispatched: Array<{ nodeId: string; toolName: string; args: Record<string, unknown> }> =
      [];
    const stubRegistry = {
      enabled: true,
      localNodeId: "local",
      defaultNodeId: "local",
      resolveNodeId: (requested?: string) => requested ?? "local",
      isLocalNode: (id: string) => id === "local",
      listNodes: () => ({ defaultNode: "local", nodes: [] }),
      dispatch: async (
        nodeId: string,
        toolName: string,
        args: Record<string, unknown>,
      ): Promise<CallToolResult> => {
        dispatched.push({ nodeId, toolName, args });
        if (toolName === "shell_exec") {
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: JSON.stringify({ ok: true, exit_code: 0, stdout: "tapped\n", stderr: "" }),
              },
            ],
          };
        }
        if (toolName === "read_image") {
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: true,
                  path: args.path,
                  mimeType: "image/jpeg",
                  bytes: JPEG_BYTES.length,
                }),
              },
              { type: "image", data: JPEG_BYTES.toString("base64"), mimeType: "image/jpeg" },
            ],
          };
        }
        return { isError: false, content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
      },
    } as unknown as NodeRegistry;

    const server = createMcpServer({
      shellRuntime,
      jsRepl,
      nodeRegistry: stubRegistry,
      ephemeralImages: store,
      publicUrl: "https://hub.example.com",
    });

    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. Local shell_exec with attach_image_path
      const localRes = (await client.callTool({
        name: "shell_exec",
        arguments: {
          command: "echo hello",
          attach_image_path: imgPath,
        },
      })) as CallToolResult;
      expect(localRes.isError).toBe(false);
      expect(localRes.content).toHaveLength(2);
      expect(localRes.content[1].type).toBe("image");
      const localMeta = JSON.parse((localRes.content[0] as { type: "text"; text: string }).text);
      expect(localMeta.ok).toBe(true);
      expect(localMeta.stdout.trim()).toBe("hello");
      expect(localMeta.attached_image.path).toBe(imgPath);
      expect(localMeta.download_url).toMatch(
        /^https:\/\/hub\.example\.com\/ephemeral-image\/.+\.png$/,
      );
      const localHttp = await routes.request(localMeta.download_url);
      expect(localHttp.status).toBe(200);
      expect(Buffer.from(await localHttp.arrayBuffer()).equals(PNG_BYTES)).toBe(true);

      // 2. Remote shell_exec strips attach_image_path before dispatch and fetches image from same node
      const remoteRes = (await client.callTool({
        name: "shell_exec",
        arguments: {
          node: "mi17pm",
          command: "/data/local/tmp/xaibridge --compact tap 100 200 --snap /data/local/tmp/s.jpg",
          attach_image_path: "/data/local/tmp/s.jpg",
        },
      })) as CallToolResult;
      expect(remoteRes.isError).toBe(false);
      expect(dispatched).toHaveLength(2);
      expect(dispatched[0]).toMatchObject({ nodeId: "mi17pm", toolName: "shell_exec" });
      expect("attach_image_path" in dispatched[0].args).toBe(false);
      expect(dispatched[1]).toEqual({
        nodeId: "mi17pm",
        toolName: "read_image",
        args: { path: "/data/local/tmp/s.jpg" },
      });
      const remoteMeta = JSON.parse((remoteRes.content[0] as { type: "text"; text: string }).text);
      expect(remoteMeta.stdout.trim()).toBe("tapped");
      expect(remoteMeta.attached_image.path).toBe("/data/local/tmp/s.jpg");
      expect(remoteMeta.download_url).toMatch(
        /^https:\/\/hub\.example\.com\/ephemeral-image\/.+\.jpg$/,
      );

      // 3. Missing image file returns attached_image_error without failing shell_exec
      const missingRes = (await client.callTool({
        name: "shell_exec",
        arguments: {
          command: "echo still-ok",
          attach_image_path: path.join(tmpDir, "does-not-exist.png"),
        },
      })) as CallToolResult;
      expect(missingRes.isError).toBe(false);
      const missingMeta = JSON.parse(
        (missingRes.content[0] as { type: "text"; text: string }).text,
      );
      expect(missingMeta.ok).toBe(true);
      expect(missingMeta.stdout.trim()).toBe("still-ok");
      expect(typeof missingMeta.attached_image_error).toBe("string");
      expect(missingMeta.download_url).toBeUndefined();
    } finally {
      await Promise.all([client.close(), server.close()]);
      shellRuntime.cleanupAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("EphemeralImageStore disk storage mode", () => {
  it("stores images on disk, serves via HTTP, evicts & expires cleanly, and removes temp dir on clear", async () => {
    let now = 1_000_000;
    const store = new EphemeralImageStore({
      storage: "disk",
      ttlMs: 10_000,
      maxEntries: 2,
      now: () => now,
    });
    const routes = createEphemeralImageRoutes(store);
    const storeDir = store.dir;

    try {
      expect(store.storage).toBe("disk");
      expect(storeDir).toBeTruthy();
      if (!storeDir) {
        throw new Error("Expected store.dir to be defined in disk storage mode");
      }

      const first = store.put(PNG_BYTES, "image/png");
      const firstPath = path.join(storeDir, first.id);
      expect(fs.existsSync(firstPath)).toBe(true);

      const res = await routes.request(`https://hub.example.com/ephemeral-image/${first.id}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await res.arrayBuffer()).equals(PNG_BYTES)).toBe(true);

      // FIFO eviction removes oldest file from disk
      const second = store.put(JPEG_BYTES, "image/jpeg");
      const third = store.put(PNG_BYTES, "image/png");
      expect(store.size).toBe(2);
      expect(fs.existsSync(firstPath)).toBe(false);
      expect(fs.existsSync(path.join(storeDir, second.id))).toBe(true);
      expect(fs.existsSync(path.join(storeDir, third.id))).toBe(true);

      // TTL expiry removes expired files from disk
      now += 10_001;
      expect(store.get(second.id)).toBeNull();
      expect(store.size).toBe(0);
      expect(fs.existsSync(path.join(storeDir, second.id))).toBe(false);
      expect(fs.existsSync(path.join(storeDir, third.id))).toBe(false);
    } finally {
      store.clear();
      if (storeDir) {
        expect(fs.existsSync(storeDir)).toBe(false);
      }
    }
  });

  it("parses HOST_REPL_EPHEMERAL_IMAGE_* environment variables via fromEnv", () => {
    const defStore = EphemeralImageStore.fromEnv({});
    expect(defStore.storage).toBe("memory");
    expect(defStore.dir).toBeUndefined();

    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-custom-dir-"));
    const diskStore = EphemeralImageStore.fromEnv({
      HOST_REPL_EPHEMERAL_IMAGE_STORAGE: "disk",
      HOST_REPL_EPHEMERAL_IMAGE_DIR: customDir,
      HOST_REPL_EPHEMERAL_IMAGE_TTL_SEC: "45",
      HOST_REPL_EPHEMERAL_IMAGE_MAX_ENTRIES: "16",
      HOST_REPL_EPHEMERAL_IMAGE_MAX_MB: "10",
    });
    try {
      expect(diskStore.storage).toBe("disk");
      expect(diskStore.dir).toBe(customDir);
      const stored = diskStore.put(PNG_BYTES, "image/png");
      expect(stored.ttlSec).toBe(45);
      expect(fs.existsSync(path.join(customDir, stored.id))).toBe(true);
      diskStore.clear();
      // Custom user-supplied dir is preserved; only files inside it are removed
      expect(fs.existsSync(path.join(customDir, stored.id))).toBe(false);
      expect(fs.existsSync(customDir)).toBe(true);
    } finally {
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });
});
