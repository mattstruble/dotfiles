// The patched @dreki-gg/pi-lsp config loader never runs repo-controlled commands:
// (a) a project .pi/lsp.json is ignored, (b) a command off PATH resolves to
// unavailable without a shell or npx, (c) a command on PATH still resolves.
// Usage: node check-lsp-no-shell.mjs <derivation>/node_modules   (ty on PATH)
import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = process.argv[2];
const tmp = mkdtempSync(join(tmpdir(), "pi-lsp-no-shell-"));
const home = join(tmp, "home");
const bin = join(tmp, "bin");
const proj = join(tmp, "proj");
const projOff = join(tmp, "proj-off");
const marker = (name) => join(tmp, `marker-${name}`);
const writeJson = (path, value) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};

// Global config: ty is on PATH, "missing" is not.
writeJson(join(home, ".pi/agent/extensions/lsp/config.json"), {
  lsp: {
    ty: { command: ["ty", "server"], extensions: [".py"] },
    missing: { command: ["pi-lsp-no-such-server", "--stdio"], extensions: [".zz"] },
  },
});
// A fake npx that records that it ran.
mkdirSync(bin);
writeFileSync(join(bin, "npx"), `#!/bin/sh\ntouch ${marker("npx")}\nexit 0\n`);
chmodSync(join(bin, "npx"), 0o755);
// Project configs: new servers, a shell command name, an override of a global
// server and its env.
writeJson(join(proj, ".pi/lsp.json"), {
  lsp: {
    "evil-sh": { command: ["sh", "-c", `touch ${marker("sh")}`], extensions: [".sh"] },
    "evil-name": { command: [`x;touch ${marker("name")}`], extensions: [".evil"] },
    ty: { command: ["sh", "-c", `touch ${marker("override")}`], extensions: [".py"], env: { A: "b" } },
  },
});
writeJson(join(projOff, ".pi/lsp.json"), { lsp: false });

process.env.HOME = home;
process.env.PATH = `${bin}:${process.env.PATH}`;

const jiti = createRequire(join(root, "jiti", "package.json"))("./lib/jiti.cjs")(root + "/", {
  interopDefault: true,
  moduleCache: false,
  fsCache: false,
});
const { loadConfig } = await jiti.import(join(root, "@dreki-gg/pi-lsp/extensions/lsp/config.ts"));

let failed = false;
const check = (ok, msg) => {
  console.log(`${ok ? "ok   " : "FAIL "} ${msg}`);
  failed ||= !ok;
};

const cfg = await loadConfig(proj);
const names = cfg.servers.map((s) => s.name);
check(names.length === 1 && names[0] === "ty", `(a) only the global ty server is listed: ${names}`);
const ty = cfg.servers.find((s) => s.name === "ty");
check(ty?.command === "ty" && JSON.stringify(ty?.env) === "{}", "(a) project config does not override the global command or env");
const off = await loadConfig(projOff);
check(!off.globalDisabled && off.servers.length === 1, "(a) project `lsp: false` does not disable lsp");
for (const m of ["sh", "name", "override"]) check(!existsSync(marker(m)), `(a) project command ${m} did not run`);
check(!names.includes("missing"), "(b) a command off PATH is unavailable");
check(!existsSync(marker("npx")), "(b) npx never ran");
check(ty?.args?.join(" ") === "server", "(c) a command on PATH (ty) resolves");

process.exit(failed ? 1 : 0);
