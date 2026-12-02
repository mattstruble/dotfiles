// Imports the extension entry point of every package in the derivation.
// Usage: node check-imports.mjs <derivation>/node_modules
// Resolution is the plain one on disk (jiti for TypeScript), including the pi
// SDK packages that pi-subagents and the others import from disk. pi is not run.
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2];
if (!root) {
  console.error("usage: node check-imports.mjs <node_modules>");
  process.exit(2);
}
const jiti = createRequire(join(root, "jiti", "package.json"))("./lib/jiti.cjs")(root + "/", {
  interopDefault: true,
  moduleCache: false,
  fsCache: false,
});

const manifest = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
let failed = 0;
for (const name of Object.keys(manifest.dependencies)) {
  const dir = join(root, name);
  if (!existsSync(dir)) {
    console.log(`skip  ${name} (not in this build)`);
    continue;
  }
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  for (const entry of pkg.pi?.extensions ?? []) {
    try {
      const mod = await jiti.import(join(dir, entry));
      const fn = typeof mod === "function" ? mod : mod?.default;
      if (typeof fn !== "function") throw new Error("no default export function");
      console.log(`ok    ${name} ${entry}`);
    } catch (err) {
      failed++;
      console.log(`FAIL  ${name} ${entry}: ${err?.message ?? err}`);
    }
  }
}
process.exit(failed ? 1 : 0);
