/**
 * Run: npx tsx --test pi/.pi/agent/extensions/directive-injection.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import reviewDispatch from "./review-dispatch.ts";
import planCriticGate from "./plan-critic-gate.ts";
import preflight from "./preflight.ts";

function stubApi() {
  const handlers: Record<string, Function[]> = {};
  const commands: Record<string, any> = {};
  const state = { dirty: false };
  const pi: any = {
    on: (name: string, h: Function) => (handlers[name] ??= []).push(h),
    registerCommand: (name: string, def: any) => (commands[name] = def),
    exec: async (cmd: string, args: string[]) =>
      cmd === "bd" && args[0] === "show"
        ? { stdout: JSON.stringify([{ title: "Implement thing" }]), stderr: "", code: 0 }
        : cmd === "git" && state.dirty
          ? { stdout: " M file.ts\n", stderr: "", code: 0 }
          : { stdout: "", stderr: "", code: 0 },
  };
  const fire = async (name: string, event: any) => {
    let last: any;
    for (const h of handlers[name] ?? []) last = (await h(event, ctx)) ?? last;
    return last;
  };
  return { pi, commands, fire, state };
}

const ctx = { cwd: "/tmp", hasUI: false, ui: { notify() {}, setStatus() {} } };
const startEvent = { systemPrompt: "BASE PROMPT", prompt: "hello" };

function assertMessage(r: any, customType: string, heading: RegExp) {
  assert.ok(r, "expected a result");
  assert.ok(!("systemPrompt" in r), "must not return systemPrompt");
  assert.equal(r.message.customType, customType);
  assert.equal(r.message.display, false);
  assert.match(r.message.content, heading);
}

test("review-dispatch injects a message once", async () => {
  const { pi, fire } = stubApi();
  reviewDispatch(pi);
  await fire("tool_call", { toolName: "bash", input: { command: "bd close x" } });
  const r = await fire("before_agent_start", { ...startEvent });
  assertMessage(r, "review-dispatch", /REVIEW DISPATCH DIRECTIVE/);
  assert.match(r.message.content, /- x: Implement thing/);
  assert.equal(await fire("before_agent_start", { ...startEvent }), undefined);
});

test("plan-critic-gate injects a message once", async () => {
  const { pi, commands, fire } = stubApi();
  planCriticGate(pi);
  await commands.critique.handler("", ctx);
  const r = await fire("before_agent_start", { ...startEvent });
  assertMessage(r, "plan-critic-gate", /PLAN CRITIC DIRECTIVE/);
  assert.equal(await fire("before_agent_start", { ...startEvent }), undefined);
});

test("preflight injects a message when the prompt triggers", async () => {
  const { pi, fire } = stubApi();
  preflight(pi);
  assert.equal(await fire("before_agent_start", { ...startEvent }), undefined);
  const r = await fire("before_agent_start", { ...startEvent, prompt: "run the workflow" });
  assertMessage(r, "preflight", /── Preflight/);
});

test("preflight skips an identical report and injects a changed one", async () => {
  const { pi, commands, fire, state } = stubApi();
  preflight(pi);
  const trigger = { ...startEvent, prompt: "run the workflow" };
  const first = await fire("before_agent_start", trigger);
  assertMessage(first, "preflight", /── Preflight/);
  assert.equal(await fire("before_agent_start", trigger), undefined);
  state.dirty = true;
  await commands.preflight.handler("", ctx); // forces a fresh run
  const changed = await fire("before_agent_start", trigger);
  assertMessage(changed, "preflight", /Working tree is dirty/);
  assert.notEqual(changed.message.content, first.message.content);
  assert.equal(await fire("before_agent_start", trigger), undefined);
});
