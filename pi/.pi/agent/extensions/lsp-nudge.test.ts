/**
 * lsp-nudge.test.ts — unit tests for the lsp hint on single-identifier searches.
 *
 * Run: node --test pi/.pi/agent/extensions/lsp-nudge.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lspNudge, { hintFor, identifierOf, isNudgeCall, searchPatternOfCommand, searchedIdentifier } from "./lsp-nudge.ts";

// Keep test runs out of the real decision log.
const logFile = join(mkdtempSync(join(tmpdir(), "lsp-nudge-")), "sub", "log.jsonl");
process.env.PI_LSP_NUDGE_LOG = logFile;
const logLines = () => readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("identifierOf", () => {
  it("accepts plain and \\b-wrapped identifiers", () => {
    assert.equal(identifierOf("fooBar"), "fooBar");
    assert.equal(identifierOf("_private_name2"), "_private_name2");
    assert.equal(identifierOf("\\bfooBar\\b"), "fooBar");
  });
  it("rejects regexes, multi-word text, short names and common words", () => {
    for (const p of ["foo.*bar", "foo bar", "foo|bar", "^foo", "foo(", "a", "ab", "2fast", "TODO", "error", "", "foo-bar"]) {
      assert.equal(identifierOf(p), undefined, p);
    }
  });
});

describe("searchPatternOfCommand", () => {
  it("reads the first positional of rg and grep", () => {
    assert.equal(searchPatternOfCommand("rg fooBar"), "fooBar");
    assert.equal(searchPatternOfCommand("rg -n 'fooBar' src/"), "fooBar");
    assert.equal(searchPatternOfCommand('grep -rn "\\bfooBar\\b" .'), "\\bfooBar\\b");
    assert.equal(searchPatternOfCommand("/usr/bin/grep fooBar x.py | head"), "fooBar");
  });
  it("sees through rtk and skips value flags", () => {
    assert.equal(searchPatternOfCommand("rtk rg -g '*.ts' -A3 fooBar"), "fooBar");
    assert.equal(searchPatternOfCommand("rg --glob '*.ts' --type ts fooBar"), "fooBar");
    assert.equal(searchPatternOfCommand("rg -nA3 fooBar"), "fooBar");
    assert.equal(searchPatternOfCommand("rg -tpy fooBar"), "fooBar");
  });
  it("uses each command's own short value flags", () => {
    assert.equal(searchPatternOfCommand("grep -r Foo src"), "Foo");
    assert.equal(searchPatternOfCommand("grep -nr Foo src"), "Foo");
    assert.equal(searchPatternOfCommand("grep -E Foo src"), "Foo");
    assert.equal(searchPatternOfCommand("grep -A3 Foo src"), "Foo");
    assert.equal(searchPatternOfCommand("rg -r X Foo src"), "Foo");
    assert.equal(searchPatternOfCommand("rg -E utf8 Foo src"), "Foo");
  });
  it("takes -e patterns, and gives up on several", () => {
    assert.equal(searchPatternOfCommand("rg -e fooBar src"), "fooBar");
    assert.equal(searchPatternOfCommand("rg -ne fooBar src"), "fooBar");
    assert.equal(searchPatternOfCommand("rg --regexp=fooBar"), "fooBar");
    assert.equal(searchPatternOfCommand("rg -e fooBar -e bazQux"), undefined);
  });
  it("skips value-taking long flags and attached -e", () => {
    assert.equal(searchPatternOfCommand("rg --color never fooBar"), "fooBar");
    for (const f of ["--colors", "--sort", "--sortr", "--encoding", "--type-add", "--max-count", "--max-depth", "--context-separator"]) {
      assert.equal(searchPatternOfCommand(`rg ${f} x fooBar src`), "fooBar", f);
    }
    assert.equal(searchPatternOfCommand("grep --color fooBar src"), "fooBar");
    assert.equal(searchPatternOfCommand("rg -efooBar src"), "fooBar");
    assert.equal(searchPatternOfCommand("rg -nefooBar src"), "fooBar");
  });
  it("gives up on machine-readable output", () => {
    const cmds = [
      "rg -l fooBar", "rg --files-with-matches fooBar", "grep -rL fooBar .", "grep --files-without-match fooBar x", "rg -c fooBar",
      "rg --count fooBar", "rg --count-matches fooBar", "rg --json fooBar", "rg -o -r X fooBar", "rg --only-matching --replace X fooBar",
      "rg -or X fooBar", "rg --files", "rg -q fooBar", "rg --quiet fooBar", "grep -q fooBar x", "grep -lr fooBar .",
    ];
    for (const c of cmds) assert.equal(searchPatternOfCommand(c), undefined, c);
    assert.equal(searchPatternOfCommand("rg -o fooBar"), "fooBar");
    assert.equal(searchPatternOfCommand("rg -L fooBar"), "fooBar");
  });
  it("ignores file-name searches, other commands and later pipeline stages", () => {
    assert.equal(searchPatternOfCommand("rg --files"), undefined);
    assert.equal(searchPatternOfCommand("rg --files -g '*.ts'"), undefined);
    assert.equal(searchPatternOfCommand("rg -l -g '*.ts'"), undefined);
    assert.equal(searchPatternOfCommand("ls | rg fooBar"), undefined);
    assert.equal(searchPatternOfCommand("cat fooBar"), undefined);
  });
});

describe("searchPatternOfCommand after prefixes", () => {
  it("finds rg after export and cd steps", () => {
    const rtk = "export RTK_DB_PATH='/tmp/h.db'; rtk rg -n '\\b_set\\b' --type py";
    assert.equal(searchedIdentifier("bash", { command: rtk }), "_set");
    const cd = "cd pkg; sed -n 1,5p a.py; rg -n '_set\\b' --type py";
    assert.equal(searchedIdentifier("bash", { command: cd }), "_set");
    assert.equal(searchedIdentifier("bash", { command: "cd a || rg fooBar" }), "fooBar");
    assert.equal(searchedIdentifier("bash", { command: "cd a && X=1 rg fooBar\nls" }), "fooBar");
  });
  it("keeps machine-readable, quoted and piped skips", () => {
    assert.equal(searchedIdentifier("bash", { command: "export X=1; rtk rg -l fooBar" }), undefined);
    assert.equal(searchedIdentifier("bash", { command: 'echo "a; rg fooBar"' }), undefined);
    assert.equal(searchedIdentifier("bash", { command: "cd a; ls | rg fooBar" }), undefined);
  });
});

describe("searchedIdentifier", () => {
  it("matches the grep tool pattern", () => {
    assert.equal(searchedIdentifier("grep", { pattern: "fooBar" }), "fooBar");
    assert.equal(searchedIdentifier("grep", { pattern: "foo bar" }), undefined);
  });
  it("matches bash rg/grep commands only", () => {
    assert.equal(searchedIdentifier("bash", { command: "rg fooBar" }), "fooBar");
    assert.equal(searchedIdentifier("bash", { command: "rg 'foo bar'" }), undefined);
    assert.equal(searchedIdentifier("bash", { command: "echo fooBar" }), undefined);
    assert.equal(searchedIdentifier("read", { pattern: "fooBar" }), undefined);
  });
});

describe("isNudgeCall", () => {
  it("fires on the 1st and every 5th", () => {
    const fired = Array.from({ length: 11 }, (_, i) => i + 1).filter(isNudgeCall);
    assert.deepEqual(fired, [1, 5, 10]);
  });
});

describe("extension", () => {
  function setup(tools: string[]) {
    const handlers: Record<string, (e: any) => any> = {};
    lspNudge({ on: (n: string, h: any) => (handlers[n] = h), getActiveTools: () => tools } as any);
    const call = (over: Record<string, unknown> = {}) =>
      handlers.tool_result({
        toolName: "grep", input: { pattern: "fooBar" }, isError: false, content: [{ type: "text", text: "a.ts:1: fooBar" }], ...over,
      });
    return { handlers, call };
  }

  it("appends the hint after the original content on calls 1 and 5", async () => {
    const { call } = setup(["read", "lsp"]);
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await call());
    assert.deepEqual(results[0].content, [
      { type: "text", text: "a.ts:1: fooBar" },
      { type: "text", text: hintFor("fooBar") },
    ]);
    assert.deepEqual(results.slice(1, 4), [undefined, undefined, undefined]);
    assert.equal(results[4].content.length, 2);
  });
  it("adds nothing without the lsp tool", async () => {
    const { call } = setup(["read", "grep"]);
    assert.equal(await call(), undefined);
  });
  it("skips error results without counting them", async () => {
    const { call } = setup(["lsp"]);
    assert.equal(await call({ isError: true }), undefined);
    assert.equal((await call()).content.length, 2);
  });
  it("restarts the count on session_start", async () => {
    const { call, handlers } = setup(["lsp"]);
    await call();
    assert.equal(await call(), undefined);
    handlers.session_start({});
    assert.equal((await call()).content.length, 2);
  });
  it("skips nested calls without counting them", async () => {
    const { call } = setup(["lsp"]);
    for (let i = 0; i < 3; i++) assert.equal(await call({ parentToolCallId: "p1", toolCallId: "p1/1" }), undefined);
    assert.equal((await call()).content.length, 2);
  });
  it("skips machine-readable bash output without counting it", async () => {
    const { call } = setup(["lsp"]);
    for (const command of ["rg -l fooBar", "rg --json fooBar", "rg -c fooBar"]) {
      assert.equal(await call({ toolName: "bash", input: { command } }), undefined, command);
    }
    assert.equal((await call({ toolName: "bash", input: { command: "rg fooBar" } })).content.length, 2);
  });
  it("keeps structuredContent", async () => {
    const { call } = setup(["lsp"]);
    assert.deepEqual((await call({ structuredContent: { n: 1 } })).structuredContent, { n: 1 });
  });

  describe("decision log", () => {
    it("logs load, session_start, a skip and a hint", async () => {
      const { call, handlers } = setup(["read", "lsp"]);
      handlers.session_start({}, { cwd: "/w", sessionManager: { getSessionId: () => "s1" } });
      await call({ toolName: "bash", input: { command: "echo hi" } });
      await call({ toolName: "bash", input: { command: "rg -n '\\bfooBar\\b' --type py" } });
      const lines = logLines().slice(-4);
      assert.deepEqual(lines.map((l) => l.event), ["load", "session_start", "tool_result", "tool_result"]);
      assert.equal(lines[1].cwd, "/w");
      assert.equal(lines[1].session, "s1");
      assert.ok(lines[0].time);
      assert.deepEqual(
        { ...lines[2], time: undefined },
        { event: "tool_result", toolName: "bash", nested: false, isError: false, lsp: true, activeTools: 2, counter: 0, decision: "no-identifier", time: undefined },
      );
      assert.equal(lines[3].decision, "hint");
      assert.equal(lines[3].identifier, "fooBar");
      assert.equal(lines[3].counter, 1);
    });
    it("logs the search pattern only for rg/grep searches", async () => {
      const { call } = setup(["lsp"]);
      await call({ toolName: "bash", input: { command: "curl -H 'Authorization: Bearer s3cret' x" } });
      await call({ toolName: "bash", input: { command: "rg -l fooBar" } });
      await call({ toolName: "bash", input: { command: "cd a && rg -n 'foo bar' --type py" } });
      await call({ toolName: "grep", input: { pattern: "fooBaz" } });
      const lines = logLines().slice(-4);
      assert.deepEqual(lines.map((l) => l.search), [undefined, undefined, "foo bar", "fooBaz"]);
      assert.ok(!JSON.stringify(lines).includes("s3cret"));
    });
    it("does not throw or change the result when the write fails", async () => {
      const blocker = join(mkdtempSync(join(tmpdir(), "lsp-nudge-")), "file");
      writeFileSync(blocker, "");
      const saved = process.env.PI_LSP_NUDGE_LOG;
      process.env.PI_LSP_NUDGE_LOG = join(blocker, "log.jsonl"); // parent is a file
      try {
        const { call, handlers } = setup(["lsp"]);
        handlers.session_start({}, {});
        assert.equal((await call()).content.length, 2);
      } finally {
        process.env.PI_LSP_NUDGE_LOG = saved;
      }
    });
  });
});
