// Drives the patched WorkflowAgent.runTurn with a fake session factory and a fake
// resource loader that offers the extension tools `lsp` and `other`, and derives the
// tool set the child session would get: pi's default core tools (read, bash, edit,
// write) plus the customTools, plus the extension tools, minus excludeTools.
// Usage: node check-workflows-tools.mjs <derivation>/node_modules
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";

const root = process.argv[2];
const dir = mkdtempSync(join(tmpdir(), "pi-workflows-tools-"));
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
const { installHostCreateAgentSession, WorkflowAgent } = await import(
  join(root, "@quintinshaw/pi-dynamic-workflows/dist/agent.js")
);

const PI_DEFAULT_TOOLS = ["read", "bash", "edit", "write"];
const EXTENSION_TOOLS = ["lsp", "other"];
const store = (name) => ({ name, label: name, description: name, parameters: {}, execute: async () => ({}) });

async function childTools(opts) {
  let captured;
  installHostCreateAgentSession(async (o) => {
    captured = o;
    throw new Error("captured");
  });
  const resourceLoader = {
    getExtensions: () => ({
      extensions: [{ tools: new Map(EXTENSION_TOOLS.map((name) => [name, { definition: { name } }])) }],
    }),
  };
  const agent = new WorkflowAgent({ cwd: dir, session: { resourceLoader }, providerMiddlewareExtensions: [] });
  await agent
    .run("x", { modelRegistry: { runtime: {} }, systemTools: [store("store_put"), store("store_get")], ...opts })
    .catch((e) => {
      if (e.message !== "captured") throw e;
    });
  const excluded = new Set(captured.excludeTools);
  return [...new Set([...PI_DEFAULT_TOOLS, ...captured.customTools.map((t) => t.name), ...EXTENSION_TOOLS])]
    .filter((n) => !excluded.has(n))
    .sort();
}

let failed = 0;
const expect = async (label, opts, want) => {
  const got = await childTools(opts);
  const ok = isDeepStrictEqual(got, [...want].sort());
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}: ${got.join(", ")}${ok ? "" : `  (want ${want.join(", ")})`}`);
};

const SYSTEM = ["store_put", "store_get"];
await expect(
  "allowlist read, grep, find, ls, bash, lsp",
  { toolNames: ["read", "grep", "find", "ls", "bash", "lsp"] },
  ["read", "grep", "find", "ls", "bash", "lsp", ...SYSTEM],
);
await expect(
  "allowlist with edit, write",
  { toolNames: ["read", "write", "edit", "bash", "grep", "find", "ls", "lsp"] },
  ["read", "write", "edit", "bash", "grep", "find", "ls", "lsp", ...SYSTEM],
);
await expect(
  "allowlist and disallowedTools",
  { toolNames: ["read", "bash", "grep"], disallowedToolNames: ["bash"] },
  ["read", "grep", ...SYSTEM],
);
// No tools: line: today's set, pi core edit/write and every extension tool included.
await expect("no allowlist", {}, [...PI_DEFAULT_TOOLS, ...EXTENSION_TOOLS, ...SYSTEM]);
process.exit(failed ? 1 : 0);
