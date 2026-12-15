/**
 * lsp-access.test.ts — unit tests for the lsp access extractor and its single registration.
 *
 * Run: node --test pi/.pi/agent/extensions/lsp-access.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import lspAccess, { lspFilePath, makeRegistrar, readLikeLspPath } from "./lsp-access.ts";

describe("lspFilePath", () => {
  it("returns the filePath string", () => {
    assert.equal(lspFilePath({ filePath: "/home/u/.kube/x.yaml", operation: "hover" }), "/home/u/.kube/x.yaml");
  });
  it("declines a missing or non-string filePath", () => {
    assert.equal(lspFilePath({}), undefined);
    assert.equal(lspFilePath({ filePath: 3 }), undefined);
    assert.equal(lspFilePath({ path: "/etc/passwd" }), undefined);
  });
});

// Mirrors config.json: path_read allows a few exceptions that the bare path deny rules would otherwise hit.
const HOME = homedir();
const fakeCheck = (surface: string, value = "") => {
  const p = value.replace(/^~/, HOME);
  const exception = [`${HOME}/.ssh/config`, `${HOME}/.ssh/known_hosts`].includes(p) || p.endsWith(".env.example");
  const secret = p.startsWith(`${HOME}/.ssh/`) || p.endsWith(".env");
  if (surface === "path_read") return { state: exception ? "allow" : secret ? "deny" : "allow" };
  if (surface === "path") return { state: secret ? "deny" : "allow" }; // bare path also covers path_write
  return { state: "allow" };
};

describe("readLikeLspPath", () => {
  const states = (m: Record<string, string>) => readLikeLspPath((s) => ({ state: m[s] ?? "allow" }));

  it("hides the path when path_read and external_directory_read allow it", () => {
    assert.equal(states({})({ filePath: "/nix/store/x.py" }), undefined);
  });
  it("keeps the path when path_read denies or asks, so the gates still see it", () => {
    assert.equal(states({ path_read: "deny" })({ filePath: "/home/u/.kube/x" }), "/home/u/.kube/x");
    assert.equal(states({ path_read: "ask" })({ filePath: "/x" }), "/x");
  });
  it("ignores the write-side rules that bare path adds", () => {
    assert.equal(states({ path: "deny", path_write: "deny" })({ filePath: "/x" }), undefined);
  });
  it("keeps the path when external_directory_read does not allow it", () => {
    assert.equal(states({ external_directory_read: "ask" })({ filePath: "/x" }), "/x");
  });
  it("declines a missing filePath", () => {
    assert.equal(states({})({}), undefined);
  });
  it("allows a path_read exception and denies a path read denies", () => {
    const extract = readLikeLspPath(fakeCheck);
    assert.equal(extract({ filePath: `${HOME}/.ssh/config` }), undefined);
    assert.equal(extract({ filePath: `${HOME}/.ssh/id_ed25519` }), `${HOME}/.ssh/id_ed25519`);
  });
});

describe("source read check", () => {
  const KEY = Symbol.for("dotfiles:lsp-source-read-check");
  const map = () => (globalThis as Record<symbol, any>)[KEY] as Map<string, (p: string) => boolean>;
  const service = () => ({ checkPermission: fakeCheck, registerToolAccessExtractor: () => () => {} });
  const start = () => {
    const handlers: Record<string, (e: unknown, ctx: unknown) => void> = {};
    lspAccess({ on: (n: string, h: any) => { handlers[n] = h; } } as any);
    return (event: string, id: string) => handlers[event]({}, { sessionManager: { getSessionId: () => id } });
  };

  it("registers per session id, mirrors the read verdict and is removed at shutdown", () => {
    const a = service();
    (globalThis as Record<symbol, unknown>)[Symbol.for("@gotgenes/pi-permission-system:session-services")] = new Map([["a", a], ["b", a]]);
    const fire = start();
    fire("session_start", "a");
    assert.equal(map().get("a")!(`${HOME}/.ssh/config`), true); // path_read exception
    assert.equal(map().get("a")!(`${HOME}/.ssh/id_ed25519`), false);
    assert.equal(map().get("a")!("/repo/src/a.py"), true);
    assert.equal(map().has("b"), false);
    fire("session_start", "b");
    fire("session_shutdown", "a");
    assert.equal(map().has("a"), false);
    assert.equal(map().has("b"), true); // another session in the process keeps its own
    fire("session_shutdown", "b");
    assert.equal(map().size, 0);
  });
  it("denies a path when external_directory_read does not allow it", () => {
    const s = { checkPermission: (surface: string) => ({ state: surface === "external_directory_read" ? "ask" : "allow" }), registerToolAccessExtractor: () => () => {} };
    makeRegistrar(() => s)("c");
    assert.equal(map().get("c")!("/outside/x.py"), false);
    map().delete("c");
  });
});

describe("makeRegistrar", () => {
  const svc = () => {
    const calls: Array<[string, unknown]> = [];
    return { calls, checkPermission: () => ({ state: "allow" }), registerToolAccessExtractor: (t: string, f: unknown) => { calls.push([t, f]); return () => {}; } };
  };

  it("registers once when the service is announced twice", () => {
    const s = svc();
    const register = makeRegistrar(() => s);
    register("a");
    register("a");
    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0][0], "lsp");
  });

  it("registers when the service shows up after the first announcement", () => {
    const s = svc();
    let live: ReturnType<typeof svc> | undefined;
    const register = makeRegistrar(() => live);
    register("a");
    live = s;
    register("a");
    assert.equal(s.calls.length, 1);
  });

  it("registers on each node's own service", () => {
    const a = svc(), b = svc();
    const register = makeRegistrar((id) => (id === "a" ? a : b));
    register("a");
    register("b");
    assert.equal(a.calls.length + b.calls.length, 2);
  });

  it("ignores a null session id", () => {
    const register = makeRegistrar(() => { throw new Error("unreachable"); });
    register(null);
  });
});
