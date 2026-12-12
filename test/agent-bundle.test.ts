import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const rootDir = path.resolve(import.meta.dirname, "..");
const bundlePath = path.join(rootDir, "dist/agent-bundle.js");

describe("standalone agent.js bundle", () => {
  it("builds a self-contained executable bundle that runs outside node_modules", () => {
    execFileSync(process.execPath, [path.join(rootDir, "scripts/build-agent.mjs")], {
      cwd: rootDir,
      stdio: "pipe",
    });

    expect(fs.existsSync(bundlePath)).toBe(true);
    const content = fs.readFileSync(bundlePath, "utf8");
    expect(content.startsWith("#!/usr/bin/env node\n")).toBe(true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-repl-agent-bundle-"));
    try {
      const copied = path.join(tmpDir, "agent.js");
      fs.copyFileSync(bundlePath, copied);

      let stderr = "";
      let exitCode = 0;
      try {
        execFileSync(process.execPath, [copied], {
          cwd: tmpDir,
          stdio: "pipe",
          env: { PATH: process.env.PATH || "" },
        });
      } catch (err: unknown) {
        const e = err as { status?: number; stderr?: Buffer };
        exitCode = e.status ?? 1;
        stderr = e.stderr?.toString("utf8") ?? "";
      }

      expect(exitCode).toBe(1);
      expect(stderr).toContain("Hub URL is required");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
