/**
 * Run: npx tsx --test pi/.pi/agent/extensions/knowledge-base.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import knowledgeBase, {
  buildInjection,
  indexInjectionEnabled,
  parseIndex,
  recoverInjectedKeys,
} from "./knowledge-base.ts";

const INDEX = `## Topics
- [[topics/kubernetes-networking|K8s Networking]] — cilium ingress service mesh
- [[topics/postgres-tuning|Postgres Tuning]] — vacuum autovacuum indexes
`;
const entries = parseIndex(INDEX);
const P1 = "how do I debug cilium ingress networking problems";

test("message shape and no systemPrompt", () => {
  const r = buildInjection(P1, entries, new Set())!;
  assert.equal(r.message.customType, "knowledge-base");
  assert.equal(r.message.display, false);
  assert.match(r.message.content, /topics\/kubernetes-networking/);
  assert.deepEqual(r.message.details.keys, ["topics/kubernetes-networking"]);
  assert.ok(!("systemPrompt" in r));
});

test("once-per-session dedup", () => {
  const inj = new Set<string>();
  assert.ok(buildInjection(P1, entries, inj));
  assert.equal(buildInjection(P1, entries, inj), undefined);
  const r = buildInjection("tune postgres vacuum autovacuum indexes", entries, inj)!;
  assert.deepEqual(r.message.details.keys, ["topics/postgres-tuning"]);
});

test("no match returns undefined", () => {
  assert.equal(buildInjection("hello there friend", entries, new Set()), undefined);
});

const kb = (id: string, keys: string[]) => ({ type: "custom_message", id, customType: "knowledge-base", details: { keys } });
const msg = (id: string) => ({ type: "message", id });

test("recovery from entries", () => {
  const keys = recoverInjectedKeys([
    msg("1"), kb("2", ["a", "b"]), msg("3"),
    { type: "custom_message", id: "4", customType: "other", details: { keys: ["z"] } },
  ]);
  assert.deepEqual([...keys].sort(), ["a", "b"]);
});

test("compaction drops keys before firstKeptEntryId", () => {
  const keys = recoverInjectedKeys([
    kb("1", ["old"]), msg("2"), kb("3", ["kept"]), msg("4"),
    { type: "compaction", id: "5", firstKeptEntryId: "3" },
    kb("6", ["new"]),
  ]);
  assert.deepEqual([...keys].sort(), ["kept", "new"]);
});

test("compacted key can be re-injected", () => {
  const inj = recoverInjectedKeys([
    kb("1", ["topics/kubernetes-networking"]), msg("2"),
    { type: "compaction", id: "3", firstKeptEntryId: "2" },
  ]);
  assert.ok(buildInjection(P1, entries, inj));
});

test("custom-message turn (no prompt) is skipped without throwing", async () => {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  knowledgeBase({ on: (name: string, h: (e: unknown, c: unknown) => unknown) => handlers.set(name, h) } as never);
  const event = {
    type: "before_agent_start",
    messageType: "custom",
    message: { customType: "subagent-result", content: "kubernetes networking cilium ingress" },
  };
  assert.equal(await handlers.get("before_agent_start")!(event, {}), undefined);
});

test("indexInjectionEnabled: only mode inject disables", () => {
  assert.equal(indexInjectionEnabled(null), true);
  assert.equal(indexInjectionEnabled("{not json"), true);
  assert.equal(indexInjectionEnabled("null"), true);
  assert.equal(indexInjectionEnabled("{}"), true);
  assert.equal(indexInjectionEnabled('{"mode":"shadow"}'), true);
  assert.equal(indexInjectionEnabled('{"mode":"off"}'), true);
  assert.equal(indexInjectionEnabled('{"mode":"Inject"}'), true);
  assert.equal(indexInjectionEnabled('{"mode":"inject"}'), false);
});

const stderrLines: string[] = [];

async function runWithHome(clientJson: string | null): Promise<unknown> {
  const home = mkdtempSync(join(tmpdir(), "kb-test-"));
  mkdirSync(join(home, "llm-wiki"), { recursive: true });
  writeFileSync(join(home, "llm-wiki", "INDEX.md"), INDEX);
  if (clientJson !== null) {
    mkdirSync(join(home, ".config", "memory-gateway"), { recursive: true });
    writeFileSync(join(home, ".config", "memory-gateway", "client.json"), clientJson);
  }
  const oldHome = process.env.HOME;
  const oldErr = console.error;
  process.env.HOME = home;
  console.error = (...a: unknown[]) => { stderrLines.push(a.join(" ")); };
  try {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    knowledgeBase({ on: (n: string, h: (e: unknown, c: unknown) => unknown) => handlers.set(n, h) } as never);
    await handlers.get("session_start")!({}, { sessionManager: { getEntries: () => [] } });
    return await handlers.get("before_agent_start")!({ messageType: "user", prompt: P1 }, {});
  } finally {
    process.env.HOME = oldHome;
    console.error = oldErr;
  }
}

test("before_agent_start suppressed when client.json mode is inject", async () => {
  stderrLines.length = 0;
  assert.equal(await runWithHome('{"mode":"inject"}'), undefined);
  assert.deepEqual(stderrLines, []);
});

test("before_agent_start injects when mode is shadow or file missing", async () => {
  for (const cfg of ['{"mode":"shadow"}', null]) {
    const r = (await runWithHome(cfg)) as { message: { content: string } } | undefined;
    assert.match(r!.message.content, /topics\/kubernetes-networking/);
  }
});

function setupHome(config: unknown | null, wikiDir: string): string {
  const home = mkdtempSync(join(tmpdir(), "kb-test-"));
  mkdirSync(join(home, wikiDir), { recursive: true });
  writeFileSync(join(home, wikiDir, "INDEX.md"), INDEX);
  if (config !== null) {
    mkdirSync(join(home, ".config", "knowledge-base"), { recursive: true });
    writeFileSync(join(home, ".config", "knowledge-base", "config.json"), JSON.stringify(config));
  }
  return home;
}

async function withHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    return await fn();
  } finally {
    process.env.HOME = oldHome;
  }
}

function load() {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const execs: { cmd: string; args: string[] }[] = [];
  knowledgeBase({
    on: (n: string, h: (e: unknown, c: unknown) => unknown) => handlers.set(n, h),
    exec: async (cmd: string, args: string[]) => {
      execs.push({ cmd, args });
      return { stdout: " M x.md\n", stderr: "", code: 0 };
    },
  } as never);
  return { handlers, execs };
}

test("reads INDEX.md from the configured wiki path and names it in the heading", async () => {
  const home = setupHome({}, "notes/wiki");
  writeFileSync(join(home, ".config", "knowledge-base", "config.json"), JSON.stringify({ wikiPath: join(home, "notes", "wiki") }));
  const r = await withHome(home, async () => {
    const { handlers } = load();
    await handlers.get("session_start")!({}, { sessionManager: { getEntries: () => [] } });
    return (await handlers.get("before_agent_start")!({ messageType: "user", prompt: P1 }, {})) as { message: { content: string } };
  });
  assert.match(r.message.content, /topics\/kubernetes-networking/);
  assert.match(r.message.content, /## Knowledge Base \(~\/notes\/wiki\)/);
});

test("default wiki heading is ~/llm-wiki without a config file", async () => {
  const home = setupHome(null, "llm-wiki");
  const r = await withHome(home, async () => {
    const { handlers } = load();
    await handlers.get("session_start")!({}, { sessionManager: { getEntries: () => [] } });
    return (await handlers.get("before_agent_start")!({ messageType: "user", prompt: P1 }, {})) as { message: { content: string } };
  });
  assert.match(r.message.content, /## Knowledge Base \(~\/llm-wiki\)/);
});

test("agent_settled runs git status, add, commit and push by default", async () => {
  const home = setupHome(null, "llm-wiki");
  const execs = await withHome(home, async () => {
    const { handlers, execs } = load();
    await handlers.get("agent_settled")!({}, {});
    return execs;
  });
  assert.equal(execs[0].cmd, "git");
  assert.match(execs[1].args.join(" "), /git add -A && git commit .* && git push/);
});

test("agent_settled runs no git command when autoPush is false", async () => {
  const home = setupHome({ autoPush: false }, "llm-wiki");
  const execs = await withHome(home, async () => {
    const { handlers, execs } = load();
    await handlers.get("agent_settled")!({}, {});
    return execs;
  });
  assert.deepEqual(execs, []);
});
