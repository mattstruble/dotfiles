// Runs the patched @dreki-gg/pi-lsp client against a fake stdio LSP server whose
// textDocument/hover answers an error code twice (call 1 and 2) and then a result:
// -32801 (ContentModified) and -32802 (ServerCancelled) are retried, -32603 is not.
// Usage: node check-lsp-retry.mjs <derivation>/node_modules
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

const dir = mkdtempSync(join(tmpdir(), "pi-lsp-retry-"));
const server = join(dir, "server.mjs");
writeFileSync(join(dir, "a.py"), "x = 1\n");
// Fake server: argv[2] is the error code for hover calls 1 and 2; later calls succeed.
writeFileSync(
  server,
  `let buf = Buffer.alloc(0), hovers = 0;
const send = (m) => { const b = JSON.stringify({ jsonrpc: "2.0", ...m }); process.stdout.write("Content-Length: " + Buffer.byteLength(b) + "\\r\\n\\r\\n" + b); };
process.stdin.on("data", (c) => {
  buf = Buffer.concat([buf, c]);
  for (;;) {
    const h = buf.indexOf("\\r\\n\\r\\n");
    if (h < 0) return;
    const len = +/Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, h).toString())[1];
    if (buf.length < h + 4 + len) return;
    const m = JSON.parse(buf.subarray(h + 4, h + 4 + len).toString());
    buf = buf.subarray(h + 4 + len);
    if (m.method === "initialize") send({ id: m.id, result: { capabilities: { hoverProvider: true } } });
    else if (m.method === "textDocument/hover") {
      hovers++;
      if (hovers <= 2) send({ id: m.id, error: { code: +process.argv[2], message: "fake " + hovers } });
      else send({ id: m.id, result: { contents: "hover after " + hovers } });
    } else if (m.method === "shutdown") send({ id: m.id, result: null });
    else if (m.method === "exit") process.exit(0);
  }
});
`,
);

const fail = (msg) => {
  console.error(`FAIL ${msg}`);
  process.exit(1);
};
const hoverWith = async (code) => {
  const client = new LspClient(
    { name: "fake", command: "node", args: [server, String(code)], extensions: [".py"], env: {}, initializationOptions: {} },
    dir,
  );
  await client.ensureInitialized();
  try {
    return { result: await client.hover(join(dir, "a.py"), { line: 0, character: 0 }) };
  } catch (error) {
    return { error: String(error) };
  } finally {
    await client.shutdown().catch(() => {});
  }
};

for (const code of [-32801, -32802]) {
  const r = await hoverWith(code);
  if (!JSON.stringify(r.result)?.includes("hover after 3")) fail(`${code} not retried to the result: ${JSON.stringify(r)}`);
  console.log(`ok    ${code} retried twice, then the result`);
}
const r = await hoverWith(-32603);
if (!r.error?.includes("-32603") || !r.error.includes("fake 1")) fail(`-32603 was retried or lost: ${JSON.stringify(r)}`);
console.log("ok    -32603 not retried");
process.exit(0);
