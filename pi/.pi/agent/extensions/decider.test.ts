/**
 * decider.test.ts — unit tests for the decider bridge extension.
 *
 * Run: npx tsx --test pi/.pi/agent/extensions/decider.test.ts
 *
 * classify runs against an injected fetch; no server and no pi packages.
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CONFIG,
  API_ID,
  buildRequestBody,
  classifyWith,
  commandToken,
  loadConfig,
  parseConfig,
  parseResponse,
  validateDeciderUrl,
  _clearTokenCache,
  type DeciderConfig,
} from "./decider.ts";

const model = { api: API_ID, provider: "decider", id: "default" };
const boolQ = {
  type: "bool",
  instructions: "Is it?",
  criteria: { true: "yes", false: "no" },
};
const context = { state: { a: 1 }, questions: { q1: boolQ } };
const cfg = (over: Partial<DeciderConfig> = {}): DeciderConfig => ({ ...DEFAULT_CONFIG, ...over });

interface Call { url: string; init: RequestInit }
function fakeFetch(body: unknown, status = 200) {
  const calls: Call[] = [];
  const fn = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  };
  return { fn, calls };
}

// ── Config ──────────────────────────────────────────────────────────

describe("config", () => {
  it("missing file gives the defaults", () => {
    const l = loadConfig(join(tmpdir(), "does-not-exist-decider.json"));
    assert.deepEqual(l.cfg, DEFAULT_CONFIG);
    assert.equal(l.disabled, false);
    assert.deepEqual(l.warnings, []);
  });

  it("defaults match the documented values", () => {
    assert.deepEqual(DEFAULT_CONFIG, {
      url: "http://127.0.0.1:8008",
      path: "/v1/systemone",
      model: "kev-latest",
      apiKeyCommand: null,
      timeoutMs: 5000,
    });
  });

  it("reads fields from a file and keeps defaults for the rest", () => {
    const dir = mkdtempSync(join(tmpdir(), "decider-"));
    const p = join(dir, "decider.json");
    writeFileSync(p, JSON.stringify({ url: "https://gw.example.com/", model: "m", apiKeyCommand: "echo t", timeoutMs: 1234 }));
    const l = loadConfig(p);
    assert.equal(l.cfg.url, "https://gw.example.com");
    assert.equal(l.cfg.path, "/v1/systemone");
    assert.equal(l.cfg.model, "m");
    assert.equal(l.cfg.apiKeyCommand, "echo t");
    assert.equal(l.cfg.timeoutMs, 1234);
    assert.equal(l.disabled, false);
  });

  it("repo decider.json equals the defaults", () => {
    const p = join(import.meta.dirname, "..", "decider.json");
    assert.ok(existsSync(p));
    assert.deepEqual(loadConfig(p).cfg, DEFAULT_CONFIG);
    assert.deepEqual(JSON.parse(readFileSync(p, "utf-8")), DEFAULT_CONFIG);
  });

  it("bad field types keep the default and warn", () => {
    const l = parseConfig({ timeoutMs: "fast", model: 3, apiKeyCommand: 5 });
    assert.deepEqual(l.cfg, DEFAULT_CONFIG);
    assert.equal(l.warnings.length, 3);
  });

  it("unparseable JSON gives the defaults and a warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "decider-"));
    const p = join(dir, "decider.json");
    writeFileSync(p, "{nope");
    const l = loadConfig(p);
    assert.deepEqual(l.cfg, DEFAULT_CONFIG);
    assert.equal(l.warnings.length, 1);
  });

  it("enabled: false disables the provider without a warning", () => {
    const l = parseConfig({ ...DEFAULT_CONFIG, enabled: false });
    assert.equal(l.disabled, true);
    assert.deepEqual(l.warnings, []);
  });

  it("enabled: true keeps the provider on; a non-boolean warns and keeps it on", () => {
    assert.equal(parseConfig({ enabled: true }).disabled, false);
    const l = parseConfig({ enabled: "no" });
    assert.equal(l.disabled, false);
    assert.equal(l.warnings.length, 1);
  });

  it("plain http to a non-loopback host disables the provider", () => {
    const l = parseConfig({ url: "http://example.com:8008" });
    assert.equal(l.disabled, true);
    assert.ok(l.warnings.some((w) => w.includes("non-loopback")));
  });
});

// ── URL validation ──────────────────────────────────────────────────

describe("validateDeciderUrl", () => {
  it("allows http to loopback", () => {
    const r = validateDeciderUrl("http://127.0.0.1:8008");
    assert.ok(r.ok);
    assert.ok(!r.disable);
    assert.equal(r.warn, undefined);
  });

  it("allows http to localhost", () => {
    const r = validateDeciderUrl("http://localhost:8008");
    assert.ok(r.ok);
    assert.ok(!r.disable);
  });

  it("allows http to ::1", () => {
    const r = validateDeciderUrl("http://[::1]:8008");
    assert.ok(r.ok);
    assert.ok(!r.disable);
  });

  it("rejects http to non-loopback", () => {
    const r = validateDeciderUrl("http://example.com:8008/v1");
    assert.ok(!r.ok);
    assert.ok(r.disable);
    assert.ok(r.warn?.includes("non-loopback"));
  });

  it("allows https to non-loopback with warning", () => {
    const r = validateDeciderUrl("https://kev.example.com/v1");
    assert.ok(r.ok);
    assert.ok(!r.disable);
    assert.ok(r.warn?.includes("leave the machine"));
  });

  it("allows https to loopback without warning", () => {
    const r = validateDeciderUrl("https://127.0.0.1:8443");
    assert.ok(r.ok);
    assert.ok(!r.disable);
    assert.equal(r.warn, undefined);
  });

  it("rejects non-http schemes", () => {
    const r = validateDeciderUrl("ftp://127.0.0.1:8008");
    assert.ok(!r.ok);
    assert.ok(r.disable);
    assert.ok(r.warn?.includes("not allowed"));
  });

  it("rejects invalid URLs", () => {
    const r = validateDeciderUrl("not-a-url");
    assert.ok(!r.ok);
    assert.ok(r.disable);
    assert.ok(r.warn?.includes("invalid URL"));
  });
});

// ── Request ─────────────────────────────────────────────────────────

describe("request", () => {
  it("body carries the real model name and maps bool to noul", () => {
    const body = buildRequestBody(cfg({ model: "kev-4b" }), context);
    assert.equal(body.model, "kev-4b");
    assert.equal(body.questions.q1.type, "noul");
    assert.equal(body.questions.q1.instructions, "Is it?");
    assert.deepEqual(body.state, { a: 1 });
    assert.equal(boolQ.type, "bool", "input not mutated");
  });

  it("passes a string state through unchanged", () => {
    assert.equal(buildRequestBody(cfg(), { state: "plain text", questions: {} }).state, "plain text");
  });

  it("posts to url + path once", async () => {
    const { fn, calls } = fakeFetch({ answers: { q1: { noul: 0.8 } } });
    await classifyWith(cfg({ url: "http://127.0.0.1:9", path: "/x" }), model, context, undefined, { fetch: fn });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:9/x");
    assert.equal(calls[0].init.method, "POST");
    const sent = JSON.parse(calls[0].init.body as string);
    assert.equal(sent.model, "kev-latest");
    assert.equal(sent.questions.q1.type, "noul");
  });
});

// ── Response ────────────────────────────────────────────────────────

describe("response", () => {
  it("accepts an answer without type", async () => {
    const { fn } = fakeFetch({ answers: { q1: { noul: 0.25 } } });
    const r = await classifyWith(cfg(), model, context, undefined, { fetch: fn });
    assert.equal(r.stopReason, "stop");
    assert.deepEqual(r.answers.q1, { type: "bool", probability: 0.25 });
    assert.equal(r.provider, "decider");
    assert.equal(r.model, "default");
  });

  it("accepts an answer with type noul", async () => {
    const { fn } = fakeFetch({ answers: { q1: { type: "noul", noul: 0.9 } } });
    const r = await classifyWith(cfg(), model, context, undefined, { fetch: fn });
    assert.equal(r.stopReason, "stop");
    assert.deepEqual(r.answers.q1, { type: "bool", probability: 0.9 });
  });

  it("returns usage when the service sends it", () => {
    const { usage } = parseResponse({ answers: { q1: { noul: 0.5 } }, usage: { input_tokens: 10, output_tokens: 2 } }, context.questions);
    assert.equal(usage.input, 10);
    assert.equal(usage.output, 2);
    assert.equal(usage.totalTokens, 12);
  });

  it("omits usage when absent", async () => {
    const { fn } = fakeFetch({ answers: { q1: { noul: 0.5 } } });
    const r = await classifyWith(cfg(), model, context, undefined, { fetch: fn });
    assert.equal("usage" in r, false);
  });

  it("missing answer, bad noul, HTTP error: error result, no throw", async () => {
    for (const [body, status] of [
      [{ answers: {} }, 200],
      [{ answers: { q1: { noul: "x" } } }, 200],
      [{ answers: { q1: { noul: 1.5 } } }, 200],
      [{ answers: { q1: { noul: -0.2 } } }, 200],
      [{}, 200],
      [{ error: "boom" }, 500],
    ] as const) {
      const { fn } = fakeFetch(body, status);
      const r = await classifyWith(cfg(), model, context, undefined, { fetch: fn });
      assert.equal(r.stopReason, "error");
      assert.ok(r.errorMessage);
    }
  });

  it("non-bool questions are an error result", async () => {
    const { fn, calls } = fakeFetch({ answers: { q1: { score: 1 } } });
    const r = await classifyWith(cfg(), model, { state: "s", questions: { q1: { type: "score" } } }, undefined, { fetch: fn });
    assert.equal(r.stopReason, "error");
    assert.equal(calls.length, 0);
  });
});

// ── Auth ────────────────────────────────────────────────────────────

describe("authorization", () => {
  beforeEach(() => _clearTokenCache());

  it("sends a bearer token when apiKeyCommand is set", async () => {
    const { fn, calls } = fakeFetch({ answers: { q1: { noul: 0.5 } } });
    const r = await classifyWith(cfg({ apiKeyCommand: "tok" }), model, context, undefined, {
      fetch: fn,
      token: async (c) => `T-${c}`,
    });
    assert.equal(r.stopReason, "stop");
    assert.equal((calls[0].init.headers as Record<string, string>)["Authorization"], "Bearer T-tok");
  });

  it("sends no Authorization header when apiKeyCommand is null", async () => {
    const { fn, calls } = fakeFetch({ answers: { q1: { noul: 0.5 } } });
    await classifyWith(cfg(), model, context, undefined, { fetch: fn });
    assert.equal("Authorization" in (calls[0].init.headers as Record<string, string>), false);
  });

  it("token failure is an error result and no request is made", async () => {
    const { fn, calls } = fakeFetch({});
    const r = await classifyWith(cfg({ apiKeyCommand: "x" }), model, context, undefined, {
      fetch: fn,
      token: async () => { throw new Error("apiKeyCommand failed (1)"); },
    });
    assert.equal(r.stopReason, "error");
    assert.ok(r.errorMessage.includes("apiKeyCommand"));
    assert.equal(calls.length, 0);
  });
});

describe("commandToken", () => {
  beforeEach(() => _clearTokenCache());

  it("caches the token per command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "decider-tok-"));
    const counter = join(dir, "count");
    const cmd = `echo x >> '${counter}'; echo tok-123`;
    assert.equal(await commandToken(cmd), "tok-123");
    assert.equal(await commandToken(cmd), "tok-123");
    assert.equal(readFileSync(counter, "utf-8").trim().split("\n").length, 1);
  });

  it("does not cache failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "decider-tok-"));
    const flag = join(dir, "flag");
    const cmd = `if [ -e '${flag}' ]; then echo good; else touch '${flag}'; exit 3; fi`;
    await assert.rejects(() => commandToken(cmd), /apiKeyCommand failed/);
    assert.equal(await commandToken(cmd), "good");
  });

  it("rejects an empty token", async () => {
    await assert.rejects(() => commandToken("true"), /no token/);
  });
});

// ── Timeout and abort ───────────────────────────────────────────────

describe("timeout and abort", () => {
  const hang = (calls: { n: number }) => (_url: string, init: RequestInit) => {
    calls.n++;
    return new Promise<Response>((_res, rej) => {
      init.signal!.addEventListener("abort", () => rej(init.signal!.reason), { once: true });
    });
  };

  it("returns an error result within about timeoutMs after one request", async () => {
    const calls = { n: 0 };
    const t0 = Date.now();
    const r = await classifyWith(cfg({ timeoutMs: 100 }), model, context, undefined, { fetch: hang(calls) });
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(r.stopReason, "error");
    assert.ok(r.errorMessage.includes("timed out"));
    assert.equal(calls.n, 1);
  });

  it("a caller abort gives stopReason aborted", async () => {
    const calls = { n: 0 };
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const r = await classifyWith(cfg({ timeoutMs: 5000 }), model, context, { signal: ac.signal }, { fetch: hang(calls) });
    assert.equal(r.stopReason, "aborted");
    assert.ok(r.errorMessage);
  });

  it("a slow token command is bounded by timeoutMs", async () => {
    const calls = { n: 0 };
    const r = await classifyWith(cfg({ timeoutMs: 100, apiKeyCommand: "slow" }), model, context, undefined, {
      fetch: hang(calls),
      token: () => new Promise<string>(() => {}),
    });
    assert.equal(r.stopReason, "error");
    assert.equal(calls.n, 0);
  });

  it("an unreachable server gives an error result, not a throw", async () => {
    const r = await classifyWith(cfg({ url: "http://127.0.0.1:1", timeoutMs: 1000 }), model, context, undefined);
    assert.notEqual(r.stopReason, "stop");
    assert.ok(r.errorMessage);
  });
});
