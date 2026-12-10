import { describe, it } from "node:test";
import * as assert from "node:assert/strict";

const { default: ext } = await import("./session-rotate.ts");

function setup() {
  const handlers = new Map<string, (e: any) => any>();
  const commands = new Map<string, any>();
  let tool: any;
  const sent: any[] = [];
  const messages: any[] = [];
  ext({
    on: (n: string, h: any) => void handlers.set(n, h),
    registerTool: (t: any) => void (tool = t),
    registerCommand: (n: string, d: any) => void commands.set(n, d),
    sendUserMessage: (t: string, o: any) => void sent.push([t, o]),
    sendMessage: (m: any, o: any) => void messages.push([m, o]),
  } as any);
  const call = (usage: any, params: any) =>
    tool.execute("id", params, undefined, undefined, { getContextUsage: () => usage });
  const settle = () => handlers.get("agent_settled")!({});
  const cmdName = () => [...commands.keys()][0];
  return { call, settle, sent, messages, commands, cmdName };
}
const u = (tokens: number | null) => ({ tokens, contextWindow: 1000, percent: tokens == null ? null : tokens / 10 });
const out = (r: any) => r.content[0].text as string;

describe("session-rotate tool", () => {
  it("is not needed below minShare and records nothing", async () => {
    const t = setup();
    const r = await t.call(u(200), { kickoff: "k", minShare: 0.5 });
    assert.match(out(r), /^not needed \(20\.0%\)$/);
    assert.equal(r.terminate, undefined);
    t.settle();
    assert.equal(t.sent.length, 0);
  });

  it("is not needed (unknown) when tokens are null and minShare > 0", async () => {
    const t = setup();
    const r = await t.call(u(null), { kickoff: "k", minShare: 0.5 });
    assert.equal(out(r), "not needed (unknown)");
    t.settle();
    assert.equal(t.sent.length, 0);
  });

  it("minShare 0 records a request even with null tokens", async () => {
    const t = setup();
    const r = await t.call(u(null), { kickoff: "k", minShare: 0 });
    assert.equal(r.terminate, true);
    t.settle();
    assert.equal(t.sent.length, 1);
  });

  it("minShare omitted behaves like 0", async () => {
    const t = setup();
    assert.equal((await t.call(u(1), { kickoff: "k" })).terminate, true);
  });

  it("records a request at or above minShare", async () => {
    const t = setup();
    const r = await t.call(u(500), { kickoff: "k", minShare: 0.5 });
    assert.equal(r.terminate, true);
    t.settle();
    assert.equal(t.sent.length, 1);
  });
});

describe("session-rotate dispatch", () => {
  it("agent_settled dispatches the command only when pending", async () => {
    const t = setup();
    t.settle();
    assert.equal(t.sent.length, 0);
    await t.call(u(900), { kickoff: "k", minShare: 0.5 });
    t.settle();
    assert.deepEqual(t.sent, [[`/${t.cmdName()}`, { expandPromptTemplates: true }]]);
  });

  it("command does not await the kickoff run", async () => {
    const t = setup();
    await t.call(u(900), { kickoff: "/skill:x 1", minShare: 0 });
    const kicks: any[] = [];
    const ctx = {
      sessionManager: { getSessionFile: () => "/p.jsonl" },
      newSession: async (o: any) => {
        assert.equal(o.parentSession, "/p.jsonl");
        await o.withSession({ sendUserMessage: (m: string, opts: any) => (kicks.push([m, opts]), new Promise(() => {})) });
        return { cancelled: false };
      },
    };
    await t.commands.get(t.cmdName()).handler("", ctx);
    assert.deepEqual(kicks, [["/skill:x 1", { expandPromptTemplates: true }]]);
    assert.equal(t.messages.length, 0);
  });

  it("surfaces a kickoff rejection", async () => {
    const t = setup();
    await t.call(u(900), { kickoff: "k", minShare: 0 });
    const notes: string[] = [];
    const ctx = {
      sessionManager: { getSessionFile: () => "/p.jsonl" },
      newSession: async (o: any) => {
        await o.withSession({
          ui: { notify: (m: string) => notes.push(m) },
          sendUserMessage: () => Promise.reject(new Error("kick boom")),
        });
        return { cancelled: false };
      },
    };
    await t.commands.get(t.cmdName()).handler("", ctx);
    await new Promise((r) => setImmediate(r));
    assert.match(notes.join(), /kick boom/);
  });

  it("newSession failure produces a message with the error text", async () => {
    const t = setup();
    await t.call(u(900), { kickoff: "k", minShare: 0 });
    const ctx = {
      sessionManager: { getSessionFile: () => "/p.jsonl" },
      ui: { notify: () => {} },
      newSession: async () => {
        throw new Error("disk full");
      },
    };
    await t.commands.get(t.cmdName()).handler("", ctx);
    assert.equal(t.messages.length, 1);
    assert.match(t.messages[0][0].content, /disk full/);
  });

  it("cancelled newSession produces a message", async () => {
    const t = setup();
    await t.call(u(900), { kickoff: "k", minShare: 0 });
    const ctx = {
      sessionManager: { getSessionFile: () => "/p.jsonl" },
      newSession: async () => ({ cancelled: true }),
    };
    await t.commands.get(t.cmdName()).handler("", ctx);
    assert.match(t.messages[0][0].content, /cancelled/);
  });

  it("command without a pending request does nothing", async () => {
    const t = setup();
    let called = false;
    await t.commands.get(t.cmdName()).handler("", { newSession: async () => void (called = true) });
    assert.equal(called, false);
  });
});
