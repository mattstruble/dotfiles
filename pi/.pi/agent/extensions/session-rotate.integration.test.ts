import { after, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// Integration checks against the installed pi package and the real pi-caffeinate extension.
// pi is located at runtime: realpath of the `pi` executable on PATH, then ../lib/node_modules/...
// Only pi's library files are imported; the pi binary itself is never run.

const PI_PKG = "@earendil-works/pi-coding-agent";

function locatePiPackage(): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const exe = join(dir, "pi");
    if (!existsSync(exe)) continue;
    let real: string;
    try {
      real = realpathSync(exe);
    } catch {
      continue;
    }
    const pkg = join(dirname(real), "..", "lib", "node_modules", PI_PKG);
    if (existsSync(join(pkg, "dist", "core", "session-manager.js"))) return realpathSync(pkg);
  }
  return null;
}

const piPkg = locatePiPackage();
const noPi = piPkg ? false : "pi executable not found on PATH (or no installed package next to it)";
const piFile = (rel: string) => pathToFileURL(join(piPkg!, "dist", rel)).href;

describe("pi session header", { skip: noPi }, () => {
  it("writes parentSession (the old session file) into the new session header", async () => {
    const { SessionManager } = await import(piFile("core/session-manager.js"));
    const root = mkdtempSync(join(tmpdir(), "session-rotate-hdr-"));

    const sm = SessionManager.create(join(root, "cwd"), join(root, "sessions"));
    const oldFile = sm.getSessionFile();
    assert.ok(oldFile);

    sm.newSession({ parentSession: oldFile });
    const newFile = sm.getSessionFile();
    assert.notEqual(newFile, oldFile);
    // pi writes the file on the first user/assistant message.
    sm.appendMessage({ role: "user", content: "kickoff", timestamp: Date.now() });
    assert.ok(existsSync(newFile), "new session file was not written");

    const header = JSON.parse(readFileSync(newFile, "utf8").split("\n")[0]);
    assert.equal(header.type, "session");
    assert.equal(header.parentSession, oldFile);
  });
});

const caffeinateBundle = join(
  homedir(),
  ".pi",
  "agent",
  "npm",
  "node_modules",
  "@narumitw",
  "pi-caffeinate",
  "dist",
  "index.ts",
);
const noCaffeinate =
  process.platform !== "darwin"
    ? "caffeinate rotation check is darwin only"
    : noPi || (existsSync(caffeinateBundle) ? false : `pi-caffeinate not installed at ${caffeinateBundle}`);

describe("pi-caffeinate across a rotation", { skip: noCaffeinate }, () => {
  const work = mkdtempSync(join(tmpdir(), "session-rotate-caff-"));
  const log = join(work, "caffeinate.log");
  const binDir = join(work, "bin");
  const spawned = new Set<number>();
  const savedEnv = { ...process.env };

  after(() => {
    for (const pid of spawned) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
    process.env = savedEnv;
  });

  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  const pidsOf = (kind: string) =>
    lines()
      .filter((l) => l.startsWith(`${kind} `))
      .map((l) => Number(l.split(" ")[1]));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const running = () => {
    const stopped = new Set(pidsOf("stop"));
    return pidsOf("start").filter((pid) => !stopped.has(pid) && alive(pid));
  };
  const waitFor = async (what: string, cond: () => boolean) => {
    for (let i = 0; i < 100; i++) {
      if (cond()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`timed out waiting for ${what}; log:\n${lines().join("\n")}`);
  };

  it("keeps an inhibitor running for the kickoff run after shutdown and restart", async () => {
    // Fake caffeinate: logs start/stop with its pid, sleeps until terminated.
    mkdirSync(binDir, { recursive: true });
    const fake = join(binDir, "caffeinate");
    writeFileSync(
      fake,
      [
        "#!/bin/sh",
        'echo "start $$" >> "$FAKE_CAFFEINATE_LOG"',
        "sleep 600 &",
        "child=$!",
        `trap 'kill "$child" 2>/dev/null; echo "stop $$" >> "$FAKE_CAFFEINATE_LOG"; exit 0' TERM INT HUP`,
        'wait "$child"',
        "",
      ].join("\n"),
    );
    chmodSync(fake, 0o755);

    process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
    process.env.FAKE_CAFFEINATE_LOG = log;
    process.env.PI_CODING_AGENT_DIR = join(work, "agent"); // no real caffeinate settings
    delete process.env.PI_CAFFEINATE_COMMAND;
    delete process.env.PI_CAFFEINATE_DISABLED;
    delete process.env.PI_CAFFEINATE_ICON;

    // The bundle imports pi's package by bare name, which does not resolve from the npm
    // dir; point that one import (getAgentDir) at the installed pi's config module.
    const src = readFileSync(caffeinateBundle, "utf8");
    const bareImport = `from "${PI_PKG}"`;
    assert.ok(src.includes(bareImport), "unexpected pi-caffeinate bundle shape");
    const patched = join(work, "pi-caffeinate.mjs");
    writeFileSync(patched, src.replace(bareImport, `from "${piFile("config.js")}"`));
    const { default: caffeinate } = await import(pathToFileURL(patched).href);

    const handlers = new Map<string, (e: any, ctx: any) => any>();
    caffeinate({ on: (n: string, h: any) => void handlers.set(n, h), registerCommand: () => {} });
    const ctx = { hasUI: false, ui: { notify: () => {}, setStatus: () => {} } };
    const fire = (name: string, event: any = {}) => handlers.get(name)!({ type: name, ...event }, ctx);

    // Old session run.
    await fire("session_start", { reason: "startup" });
    await fire("agent_start");
    await waitFor("inhibitor after the old agent_start", () => running().length === 1);
    const firstPid = running()[0];
    spawned.add(firstPid);

    // Rotation: the run ends, the old session shuts down, the new one starts and runs the kickoff.
    await fire("agent_end");
    await fire("session_shutdown", { reason: "new" });
    await fire("session_start", { reason: "new" });
    // A stop between session_shutdown and the kickoff agent_start is expected and allowed.
    await fire("agent_start");
    await waitFor("inhibitor after the kickoff agent_start", () => running().length === 1);
    const secondPid = running()[0];
    spawned.add(secondPid);

    assert.notEqual(secondPid, firstPid, `expected a fresh inhibitor; log:\n${lines().join("\n")}`);

    await fire("agent_end");
    await waitFor("inhibitor released after the kickoff run ends", () => running().length === 0);
  });
});
