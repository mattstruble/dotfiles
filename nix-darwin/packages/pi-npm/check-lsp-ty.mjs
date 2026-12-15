// Runs the patched @dreki-gg/pi-lsp client against `ty server` on a two-file project:
// hover on a cross-module call must return the function signature within 10 s, and the
// patched `lsp` tool's definition and references results carry the source line of a file
// only when the per-session read check registered by the host allows it (none: bare).
// Usage: node check-lsp-ty.mjs <derivation>/node_modules   (ty on PATH)
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = process.argv[2];
const jiti = createRequire(join(root, "jiti", "package.json"))("./lib/jiti.cjs")(root + "/", {
  interopDefault: true,
  moduleCache: false,
  fsCache: false,
});
const { LspClient } = await jiti.import(join(root, "@dreki-gg/pi-lsp/extensions/lsp/client.ts"));

const proj = mkdtempSync(join(tmpdir(), "pi-lsp-ty-"));
writeFileSync(join(proj, "pyproject.toml"), '[project]\nname = "demo"\nversion = "0.1.0"\n');
writeFileSync(join(proj, "mod.py"), 'def greet(name: str) -> str:\n    return f"hi {name}"\n');
writeFileSync(join(proj, "main.py"), 'from mod import greet\n\nprint(greet("x"))\n');

const client = new LspClient(
  { name: "ty", command: "ty", args: ["server"], extensions: [".py"], env: {}, initializationOptions: {} },
  proj,
);
const fail = (msg) => {
  console.error(`FAIL ${msg}`);
  process.exit(1);
};
const timeout = setTimeout(() => fail("no hover answer within 10 s"), 10_000);
await client.ensureInitialized();
await client.openDocument(join(proj, "mod.py"));
const hover = await client.hover(join(proj, "main.py"), { line: 2, character: 6 });
clearTimeout(timeout);
const text = JSON.stringify(hover);
console.log(text);
if (!text?.includes("greet(name: str) -> str")) fail("hover lacks the greet signature");
console.log("ok    ty hover");

// The real tool program, with a one-client server manager.
const { registerLspTool } = await jiti.import(join(root, "@dreki-gg/pi-lsp/extensions/lsp/tools.ts"));
let tool;
registerLspTool({ registerTool: (t) => (tool = t) }, {
  clientsForFile: () => [client],
  clientForFileWithCapability: () => client,
  anyClient: () => client,
  getRootPath: () => proj,
});
const SOURCE_READ_CHECKS = Symbol.for("dotfiles:lsp-source-read-check");
const checks = (globalThis[SOURCE_READ_CHECKS] = new Map());
const ctx = (id) => ({ sessionManager: { getSessionId: () => id } });
const call = async (operation, session = "s") =>
  (await tool.execute("t", { operation, filePath: join(proj, "main.py"), line: 3, character: 8 }, undefined, undefined, ctx(session)))
    .content[0].text;
const DEF_SRC = "mod.py:1:5  def greet(name: str) -> str:";
const REF_SRC = 'main.py:3:7  print(greet("x"))';

// No function registered for the session: every location stays bare.
const bare = await call("goToDefinition");
console.log(bare);
if (!/mod\.py:1:5$/m.test(bare) || bare.includes("def greet(name")) fail("no check registered, yet the definition has a source line");
const bareRefs = await call("findReferences");
if (/print\(greet/.test(bareRefs)) fail("no check registered, yet the references have a source line");
console.log("ok    ty no check: bare locations");

// A function that allows the fixture files: source lines appear. The check gets absolute paths.
const seen = [];
checks.set("s", (p) => (seen.push(p), p.startsWith(proj)));
const def = await call("goToDefinition");
console.log(def);
if (!def.includes(DEF_SRC)) fail("definition lacks the source line");
const refs = await call("findReferences");
console.log(refs);
if (!refs.includes(REF_SRC)) fail("references lack the call source line");
if (seen.some((p) => !p.startsWith("/"))) fail(`check got a relative path: ${seen}`);
if ((await call("goToDefinition", "other")).includes("def greet(name")) fail("another session id used this session's check");
console.log("ok    ty definition and references source lines");

// A function that denies the definition file: that location is bare and the file is not read.
const denied = [];
checks.set("s", (p) => (denied.push(p), !p.endsWith("mod.py")));
// The function is the only gate before the read, so a bare location means the file was not read.
const part = await call("goToDefinition");
const partRefs = await call("findReferences");
console.log(part, partRefs);
if (!/mod\.py:1:5$/m.test(part) || part.includes("def greet(name")) fail("denied definition file kept its source line");
if (!partRefs.includes(REF_SRC)) fail("allowed file lost its source line");
if (!denied.some((p) => p.endsWith("mod.py"))) fail("the check never saw the definition file");
console.log("ok    ty denying check: bare location, file not read");

const guide = tool.promptGuidelines.join("\n");
if (/faster and needs no server/.test(guide) || !/Use rg for text search, comments, config files and file discovery/.test(guide))
  fail("promptGuidelines still steer away from lsp");
console.log("ok    promptGuidelines");
await client.shutdown().catch(() => {});
process.exit(0);
