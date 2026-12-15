import { appendFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// lsp-nudge — Pi extension
// When grep/rg searches for one code identifier, append a one-line hint that `lsp` answers definition,
// reference and caller questions exactly. Fires on the 1st matching call per session and every 5th after,
// and only where pi.getActiveTools() lists `lsp` (every agent file with `lsp` in its tools: line, plus the main session).

// Words that match the identifier regex but are never a symbol worth an lsp lookup.
const COMMON_WORDS = new Set([
  "todo", "fixme", "xxx", "hack", "error", "errors", "warn", "warning", "info", "debug", "true", "false", "null",
  "none", "the", "and", "for", "not", "this", "that", "with", "from", "return", "import", "export", "const", "let", "var",
]);

/** The identifier a pattern searches for (plain or `\b…\b`), else undefined. */
export function identifierOf(pattern: string): string | undefined {
  const name = /^(?:\\b)?([A-Za-z_][A-Za-z0-9_]*)(?:\\b)?$/.exec(pattern.trim())?.[1];
  return name && name.length >= 3 && !COMMON_WORDS.has(name.toLowerCase()) ? name : undefined;
}

// Long flags that consume the next token. shortcut: rare flags missing; extend on a miss.
const LONG_VALUE_FLAGS = new Set([
  "--glob", "--iglob", "--type", "--type-not", "--type-add", "--after-context", "--before-context", "--context",
  "--max-count", "--max-depth", "--max-columns", "--threads", "--replace", "--include", "--exclude", "--exclude-dir", "--file",
  "--color", "--colors", "--sort", "--sortr", "--encoding", "--context-separator",
]);
// Short value letters differ per command: grep -r/-E/-t/-T take no value, rg -r/-E/-t/-T do.
const SHORT_VALUE_FLAGS: Record<string, string> = { rg: "gtTABCmjdMrEf", grep: "ABCmfdD", egrep: "ABCmfdD" };
// Flags whose output is for a parser (file lists, counts, JSON, exit status), not for reading matches. rg -L is --follow.
const MACHINE_LONG_FLAGS = new Set([
  "--files-with-matches", "--files-without-match", "--count", "--count-matches", "--json", "--files", "--quiet", "--silent",
]);
const MACHINE_SHORT_FLAGS: Record<string, string> = { rg: "lcq", grep: "lLcq", egrep: "lLcq" };

/** Simple commands of a shell line as token lists; quote-aware. `piped` marks a command after a single `|`. */
export function commandsOf(command: string): { tokens: string[]; piped: boolean }[] {
  const out: { tokens: string[]; piped: boolean }[] = [];
  let tokens: string[] = [];
  let piped = false;
  let cur = "";
  let has = false;
  let quote = "";
  const endToken = () => {
    if (has) tokens.push(cur);
    cur = "";
    has = false;
  };
  for (let k = 0; k < command.length; k++) {
    const ch = command[k];
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
    } else if (/[|;&\n]/.test(ch)) {
      endToken();
      if (tokens.length) out.push({ tokens, piped });
      tokens = [];
      piped = ch === "|" && command[k + 1] !== "|" && command[k - 1] !== "|";
    } else if (/\s/.test(ch)) endToken();
    else {
      cur += ch;
      has = true;
    }
  }
  endToken();
  if (tokens.length) out.push({ tokens, piped });
  return out;
}

/** The single search pattern of the first `rg`/`grep` command (optionally behind `rtk`) that starts a pipeline; export, cd and NAME=value steps before it are skipped. Undefined for none or machine-readable output. */
export function searchPatternOfCommand(command: string): string | undefined {
  for (const { tokens, piped } of commandsOf(command)) {
    if (piped) continue;
    const t = tokens.slice(tokens.findIndex((x) => !/^[A-Za-z_]\w*=/.test(x)));
    const cmd = (t[t[0] === "rtk" ? 1 : 0] ?? "").split("/").pop() ?? "";
    if (SHORT_VALUE_FLAGS[cmd] !== undefined) return patternOf(t);
  }
  return undefined;
}

function patternOf(t: string[]): string | undefined {
  let i = t[0] === "rtk" ? 1 : 0;
  const cmd = (t[i] ?? "").split("/").pop() ?? "";
  const shortValue = SHORT_VALUE_FLAGS[cmd];
  const flagged: string[] = [];
  let positional: string | undefined;
  let machine = false;
  let onlyMatching = false;
  let replace = false;
  for (i++; i < t.length; i++) {
    const a = t[i];
    if (MACHINE_LONG_FLAGS.has(a)) machine = true;
    if (a === "--only-matching") onlyMatching = true;
    if (a === "--replace" || a.startsWith("--replace=")) replace = true;
    if (a === "-e" || a === "--regexp") flagged.push(t[++i] ?? "");
    else if (a.startsWith("--regexp=")) flagged.push(a.slice(9));
    else if (a.startsWith("--")) i += LONG_VALUE_FLAGS.has(a) && (a !== "--color" || cmd === "rg") ? 1 : 0;
    else if (a.length > 1 && a[0] === "-") {
      // Short cluster such as -rn or -nA3: the first value letter takes the rest, or the next token if last.
      for (let j = 1; j < a.length; j++) {
        const c = a[j];
        if (MACHINE_SHORT_FLAGS[cmd].includes(c)) machine = true;
        if (c === "o") onlyMatching = true;
        if (c !== "e" && !shortValue.includes(c)) continue;
        if (c === "r" && cmd === "rg") replace = true;
        const value = a.slice(j + 1) || (t[++i] ?? "");
        if (c === "e") flagged.push(value);
        break;
      }
    } else positional ??= a;
  }
  if (machine || (onlyMatching && replace)) return undefined;
  return flagged.length ? (flagged.length === 1 ? flagged[0] : undefined) : positional;
}

/** The identifier searched by a grep tool call or an rg/grep bash call, else undefined. */
export function searchedIdentifier(toolName: string, input: Record<string, unknown>): string | undefined {
  if (toolName === "grep") return typeof input.pattern === "string" ? identifierOf(input.pattern) : undefined;
  if (toolName !== "bash" || typeof input.command !== "string") return undefined;
  const pattern = searchPatternOfCommand(input.command);
  return pattern === undefined ? undefined : identifierOf(pattern);
}

/** The pattern of a grep tool call or an rg/grep bash call, else undefined. */
function searchTextOf(toolName: string, input: Record<string, unknown>): string | undefined {
  if (toolName === "grep") return typeof input.pattern === "string" ? input.pattern : undefined;
  return typeof input.command === "string" ? searchPatternOfCommand(input.command) : undefined;
}

/** Fire on the 1st matching call and every 5th after (1, 5, 10, …). */
export function isNudgeCall(n: number): boolean {
  return n === 1 || n % 5 === 0;
}

export function hintFor(name: string): string {
  return `hint: for the definition, references or callers of ${name}, lsp (goToDefinition, findReferences, incomingCalls) is exact`;
}

const LOG_MAX_BYTES = 1024 * 1024;

/** Decision log path; PI_LSP_NUDGE_LOG overrides it (tests). Read per write. */
function logPath(): string {
  return process.env.PI_LSP_NUDGE_LOG || join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi", "lsp-nudge.jsonl");
}

/** Append one JSON line; best effort, truncates the file past 1 MB, never throws. */
function log(entry: Record<string, unknown>): void {
  try {
    const path = logPath();
    mkdirSync(dirname(path), { recursive: true });
    try {
      if (statSync(path).size > LOG_MAX_BYTES) writeFileSync(path, "");
    } catch { /* no file yet */ }
    appendFileSync(path, JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n");
  } catch { /* logging must not affect the tool result */ }
}

function sessionIdOf(ctx: any): string | undefined {
  try { return ctx?.sessionManager?.getSessionId?.(); } catch { return undefined; }
}

export default function (pi: ExtensionAPI) {
  let count = 0;
  log({ event: "load" });
  pi.on("session_start", async (_event, ctx) => {
    count = 0;
    log({ event: "session_start", session: sessionIdOf(ctx), cwd: (ctx as any)?.cwd });
  });
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "bash" && event.toolName !== "grep") return;
    const input = event.input ?? {};
    let tools: string[] | undefined;
    try { tools = pi.getActiveTools(); } catch { /* logged as lsp:false */ }
    const rec: Record<string, unknown> = {
      event: "tool_result",
      session: sessionIdOf(ctx),
      toolName: event.toolName,
      // Only the rg/grep pattern is logged; other bash commands can hold tokens.
      search: searchTextOf(event.toolName, input)?.slice(0, 200),
      nested: Boolean(event.parentToolCallId),
      isError: Boolean(event.isError),
      lsp: Boolean(tools?.includes("lsp")),
      activeTools: tools?.length,
    };
    const skip = (decision: string) => void log({ ...rec, counter: count, decision });
    // Nested calls (codemode ctx.executeTool) carry parentToolCallId; their output is parsed by a script.
    if (event.isError) return skip("error");
    if (event.parentToolCallId) return skip("nested");
    if (!rec.lsp) return skip("no-lsp");
    const name = searchedIdentifier(event.toolName, input);
    rec.identifier = name;
    if (!name) return skip("no-identifier");
    if (!isNudgeCall(++count)) return skip("not-nudge-call");
    log({ ...rec, counter: count, decision: "hint" });
    const content = [...(event.content ?? []), { type: "text" as const, text: hintFor(name) }];
    return event.structuredContent !== undefined ? { content, structuredContent: event.structuredContent } : { content };
  });
}
