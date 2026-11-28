// Production build: one ESM bundle. tsc only type-checks (noEmit); esbuild resolves the imports.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
// npm packages stay external (installed next to the bundle); workspace sources (@zenith/*) are bundled.
const external = Object.keys(pkg.dependencies ?? {}).filter((name) => !name.startsWith("@zenith/"));

await build({
  entryPoints: [fileURLToPath(new URL("../src/server.ts", import.meta.url))],
  outfile: fileURLToPath(new URL("../dist/server.js", import.meta.url)),
  bundle: true,
  platform: "node",
  target: "node26",
  format: "esm",
  sourcemap: true,
  external,
  logLevel: "info",
});
