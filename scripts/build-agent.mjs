import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entryPoint = path.join(rootDir, "src/cli/agent.ts");
const outfile = path.join(rootDir, "dist/agent-bundle.js");

await build({
  entryPoints: [entryPoint],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: true,
  external: ["@lydell/node-pty", "node-pty"],
  banner: {
    js: 'import { createRequire as __hostReplCreateRequire } from "node:module"; const require = __hostReplCreateRequire(import.meta.url);',
  },
  outfile,
});

fs.chmodSync(outfile, 0o755);
