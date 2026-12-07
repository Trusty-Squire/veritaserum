import { build } from "esbuild";

await build({
  entryPoints: ["src/hook-cli.cts"],
  outfile: "dist/hook-cli.cjs",
  platform: "node",
  target: "node24",
  format: "cjs",
  bundle: true,
  external: ["./run-audit.js", "./block.js", "./audit-runner.js"],
  define: { "import.meta.url": "hookModuleUrl" },
  banner: { js: 'const hookModuleUrl = require("node:url").pathToFileURL(__filename).href;' },
});
