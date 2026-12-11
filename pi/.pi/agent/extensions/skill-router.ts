/**
 * skill-router — automatic skill injection and commit gate.
 *
 * Replaces skill-enforcer.ts. Per user turn at before_agent_start:
 *   1. Named-skill rule (score 1.0): catalog name found in the prompt text.
 *   2. Route-prompt rule (score 0.75): keywords from the skill's SKILL.md
 *      frontmatter (metadata.route-prompt) match the prompt text. Skills with
 *      disable-model-invocation: true are never routed.
 *   3. Sort hits by (score desc, name desc), keep top 2 with score >= 0.5.
 *   4. Drop skills already in context (injected, read via tool, explicit /skill).
 *   5. Inject remaining skill bodies as custom_message entries.
 *   6. Replace <available_skills> with a names-only list.
 *   7. Block git commit until git-commit is in context.
 *   8. Record each decision as a session entry for measurement.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname, resolve as resolvePath } from "node:path";
import { homedir } from "node:os";

// ── Config ──────────────────────────────────────────────────────────

interface RouterConfig {
  mode: "inject" | "shadow" | "off";
  /** Kev probability a rule hit needs to be injected. */
  threshold: number;
  /** Per-turn latency budget for the decider call; on expiry the rules fallback runs. */
  timeoutMs: number;
  catalog: string;
  maxSkillsPerTurn: number;
  maxSkillsPerTask: number;
  /**
   * Child role -> skill types the router may inject into that role. A skill
   * with no `type` is always allowed. Roles absent from the table and the main
   * session are unrestricted.
   */
  roleTypes: Record<string, string[]>;
}

/** Values the top-level `type` of a skill may take; the role table is validated against them. */
const SKILL_TYPES = ["design", "process", "reference", "technique"];

const DEFAULT_CONFIG: RouterConfig = {
  mode: "inject",
  threshold: 0.30,
  timeoutMs: 1500,
  catalog: "~/.pi/agent/skill-profiles/all",
  maxSkillsPerTurn: 2,
  maxSkillsPerTask: 3,
  roleTypes: {},
};

function expandTilde(p: string): string {
  if (p.startsWith("~/")) return join(process.env.HOME ?? "", p.slice(2));
  if (p === "~") return process.env.HOME ?? "";
  return p;
}

let _configWarnFired = false;

function loadConfig(): RouterConfig {
  const configPath = join(process.env.HOME ?? "", ".pi/agent/skill-router.json");
  if (!existsSync(configPath)) return { ...DEFAULT_CONFIG };
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf-8"));
    if (typeof raw !== "object" || raw === null) {
      if (!_configWarnFired) {
        _configWarnFired = true;
        console.warn("[skill-router] config is not an object; using defaults");
      }
      return { ...DEFAULT_CONFIG };
    }
    const cfg: RouterConfig = { ...DEFAULT_CONFIG, roleTypes: {} };
    const badFields: string[] = [];

    // mode
    if (raw.mode === "inject" || raw.mode === "shadow" || raw.mode === "off") {
      cfg.mode = raw.mode;
    } else if (raw.mode !== undefined) {
      badFields.push("mode");
    }

    // maxSkillsPerTurn
    if (typeof raw.maxSkillsPerTurn === "number" && raw.maxSkillsPerTurn > 0) {
      cfg.maxSkillsPerTurn = raw.maxSkillsPerTurn;
    } else if (raw.maxSkillsPerTurn !== undefined) {
      badFields.push("maxSkillsPerTurn");
    }

    // maxSkillsPerTask
    if (typeof raw.maxSkillsPerTask === "number" && raw.maxSkillsPerTask > 0) {
      cfg.maxSkillsPerTask = raw.maxSkillsPerTask;
    } else if (raw.maxSkillsPerTask !== undefined) {
      badFields.push("maxSkillsPerTask");
    }

    // catalog
    if (typeof raw.catalog === "string" && raw.catalog.length > 0) {
      cfg.catalog = raw.catalog;
    } else if (raw.catalog !== undefined) {
      badFields.push("catalog");
    }

    // threshold
    if (typeof raw.threshold === "number" && raw.threshold >= 0 && raw.threshold <= 1) {
      cfg.threshold = raw.threshold;
    } else if (raw.threshold !== undefined) {
      badFields.push("threshold");
    }

    // timeoutMs
    if (typeof raw.timeoutMs === "number" && raw.timeoutMs > 0) {
      cfg.timeoutMs = raw.timeoutMs;
    } else if (raw.timeoutMs !== undefined) {
      badFields.push("timeoutMs");
    }

    // roleTypes: { role: [allowed skill types] }; an invalid entry is dropped
    // (that role stays unrestricted) and named in the warning.
    if (raw.roleTypes !== undefined) {
      if (typeof raw.roleTypes === "object" && raw.roleTypes !== null && !Array.isArray(raw.roleTypes)) {
        for (const [role, types] of Object.entries(raw.roleTypes)) {
          if (
            role.length > 0 && Array.isArray(types) &&
            types.every((t) => typeof t === "string" && SKILL_TYPES.includes(t))
          ) {
            cfg.roleTypes[role] = [...(types as string[])];
          } else {
            badFields.push(`roleTypes.${role}`);
          }
        }
      } else {
        badFields.push("roleTypes");
      }
    }

    // Report all invalid fields in one warning
    if (badFields.length > 0 && !_configWarnFired) {
      _configWarnFired = true;
      console.warn(`[skill-router] invalid config fields: ${badFields.join(", ")}; using defaults for those`);
    }

    return cfg;
  } catch {
    if (!_configWarnFired) {
      _configWarnFired = true;
      console.warn("[skill-router] invalid JSON in config; using defaults");
    }
    return { ...DEFAULT_CONFIG };
  }
}

// ── Module-level config ─────────────────────────────────────────────
let _config = loadConfig();

/** Replace the active config. For testing only. */
function _setConfig(cfg: RouterConfig): void { _config = cfg; }
/** Return the active config. */
function _getConfig(): RouterConfig { return _config; }

const MAX_STATE_CHARS = 2000;
const SCORE_NAMED = 1.0;
const SCORE_ROUTE_PROMPT = 0.75;
const MIN_SCORE = 0.5;
const CUSTOM_TYPE = "skill-router";
const DECISION_ENTRY = "skill-router-decision";
const GIT_COMMIT_SKILL_MARKER = "[skill-router] git-commit skill loaded for this commit:";
const SKILLS_CALL_MARKER = "[skill-router] skills loaded for this call:";

// ── Commit-gate command introspection ────────────────────────────────
//
// Ceiling: shell-lite scan, not a real parser. For example, `bash <<EOF`
// bodies that do run are not seen after stripping.

/**
 * Strip shell constructs that are not executed as commands:
 *   - Heredoc bodies (<<EOF ... EOF, <<'EOF', <<-EOF, <<"EOF")
 *   - Single-quoted string contents
 *   - Double-quoted string contents
 *   - # comments (outside quotes)
 * Returns the remaining text for command-position scanning.
 */
function stripShellNonCommands(cmd: string, quoteMarker = ""): string {
  // Phase 1: strip heredoc bodies.  We look for <<[-]?['"]?WORD['"]? and
  // remove everything from the next newline up to and including the line
  // matching the bare delimiter.
  let result = cmd;
  const heredocRe = /<<-?\s*['"]?(\w+)['"]?/g;
  let hm: RegExpExecArray | null;
  // Process from last to first so indices stay valid
  const heredocs: Array<{ start: number; end: number }> = [];
  while ((hm = heredocRe.exec(result)) !== null) {
    const delim = hm[1];
    const afterOp = hm.index + hm[0].length;
    const nlPos = result.indexOf("\n", afterOp);
    if (nlPos === -1) continue;
    const bodyStart = nlPos; // include the newline
    const endRe = new RegExp(`^${delim}\\s*$`, "m");
    const bodySlice = result.slice(nlPos + 1);
    const endMatch = endRe.exec(bodySlice);
    if (!endMatch) continue;
    const bodyEnd = nlPos + 1 + endMatch.index + endMatch[0].length;
    heredocs.push({ start: bodyStart, end: bodyEnd });
  }
  // Remove from last to first
  for (let i = heredocs.length - 1; i >= 0; i--) {
    result = result.slice(0, heredocs[i].start) + result.slice(heredocs[i].end);
  }

  // Phase 2: strip single-quoted strings, double-quoted strings, and comments.
  // Walk character by character.
  let out = "";
  let i = 0;
  while (i < result.length) {
    const ch = result[i];
    if (ch === "$" && i + 1 < result.length && result[i + 1] === "'") {
      // ANSI-C $'...' string: skip content, honoring backslash escapes
      let j = i + 2;
      while (j < result.length) {
        if (result[j] === "\\" ) { j += 2; continue; }
        if (result[j] === "'") break;
        j++;
      }
      i = j + 1;
      out += quoteMarker;
      continue;
    }
    if (ch === "'" ) {
      // Single-quoted string: skip to closing '
      const end = result.indexOf("'", i + 1);
      if (end === -1) { i++; continue; }
      i = end + 1;
      out += quoteMarker;
      continue;
    }
    if (ch === '"') {
      // Double-quoted string: skip to closing " (respecting \")
      let j = i + 1;
      while (j < result.length) {
        if (result[j] === "\\" ) { j += 2; continue; }
        if (result[j] === '"') break;
        j++;
      }
      i = j + 1;
      out += quoteMarker;
      continue;
    }
    if (ch === "#") {
      // Comment: skip to end of line
      const eol = result.indexOf("\n", i);
      if (eol === -1) break;
      i = eol; // keep the newline
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Detect a real `git commit` invocation at a command position in a shell
 * command string.  Strips non-command text, splits into command segments,
 * then matches git plus global options plus `commit`.
 */
function isRealGitCommit(cmd: string): boolean {
  const stripped = stripShellNonCommands(cmd);
  // Split on command boundaries
  const segments = stripped.split(/[;\n]|&&|\|\||\|/);
  for (const seg of segments) {
    // Also split on ( and $( — use a secondary split
    const subsegments = seg.split(/\(/);
    for (const sub of subsegments) {
      if (testSegmentForGitCommit(sub.trim())) return true;
    }
  }
  return false;
}

/** Strip leading VAR=value assignments and sudo/env/command/exec wrappers from a command segment. */
function stripCommandPrefixes(seg: string): string {
  // Strip leading VAR=value assignments
  let s = seg;
  while (/^\w+=\S*\s/.test(s)) {
    s = s.replace(/^\w+=\S*\s+/, "");
  }
  // Strip optional command wrappers
  while (/^(?:sudo|env|command|exec)\s/.test(s)) {
    s = s.replace(/^(?:sudo|env|command|exec)\s+/, "");
  }
  return s;
}

/** Split a shell command into command-position segments (non-commands stripped). */
function commandSegments(cmd: string): string[] {
  const out: string[] = [];
  for (const seg of stripShellNonCommands(cmd).split(/[;\n]|&&|\|\||\|/)) {
    for (const sub of seg.split(/\(/)) out.push(sub.trim());
  }
  return out;
}

/** Test a single command segment (already split on boundaries) for git commit. */
function testSegmentForGitCommit(seg: string): boolean {
  const s = stripCommandPrefixes(seg);
  // Must start with "git" now
  if (!s.startsWith("git") || (s.length > 3 && /\w/.test(s[3]))) return false;
  // Walk past "git" and consume global options to find the subcommand
  let rest = s.slice(3).trimStart();
  // Consume global options
  while (rest.length > 0) {
    // Options that take a value: -C <path>, -c <key=value>
    const shortOpt = rest.match(/^-[CcP]\s+\S+\s*/);
    if (shortOpt) { rest = rest.slice(shortOpt[0].length).trimStart(); continue; }
    // --option=value
    const longOptEq = rest.match(/^--[a-z][a-z0-9-]+=\S*\s*/);
    if (longOptEq) { rest = rest.slice(longOptEq[0].length).trimStart(); continue; }
    // --option <value> (for known options that take a separate arg)
    const longOptSep = rest.match(/^--(?:git-dir|work-tree|exec-path|namespace)\s+\S+\s*/);
    if (longOptSep) { rest = rest.slice(longOptSep[0].length).trimStart(); continue; }
    // Boolean long options
    const longBool = rest.match(/^--(?:no-pager|bare|paginate|no-replace-objects|literal-pathspecs|glob-pathspecs|noglob-pathspecs|no-optional-locks)\s*/);
    if (longBool) { rest = rest.slice(longBool[0].length).trimStart(); continue; }
    // -P (alias for --no-pager)
    if (rest.startsWith("-P") && (rest.length === 2 || /\s/.test(rest[2]))) {
      rest = rest.slice(2).trimStart(); continue;
    }
    break;
  }
  // The next word should be the subcommand
  const subCmd = rest.match(/^(\S+)/);
  return subCmd !== null && subCmd[1] === "commit";
}

/** A task is a coding task when it has write/edit tools or sets worktree/allowTreeMutation. */
function isCodingTask(task: any): boolean {
  if (Array.isArray(task.tools)) {
    for (const t of task.tools) {
      const name = typeof t === "string" ? t : t?.name;
      if (name === "write" || name === "edit") return true;
    }
  }
  if (task.worktree === true || task.allowTreeMutation === true) return true;
  return false;
}

/** Extract the repo root from "Repo root: <path>" in task text, or fall back to dir. */
function resolveRepoRoot(taskText: string, fallbackDir: string): string {
  const m = taskText.match(/Repo root:\s*(.+)/m);
  if (m) {
    const candidate = m[1].trim();
    try {
      if (statSync(candidate).isDirectory()) return candidate;
    } catch { /* fall through */ }
  }
  return fallbackDir;
}

const EXTENSIONLESS_NAMES = new Set(["Dockerfile", "Makefile", "Containerfile", "Justfile", "Jenkinsfile", "Vagrantfile", "Rakefile", "Gemfile"]);

/** Path-like tokens (first 2000 chars): contain "/", end in name.ext, or are a known extensionless name. */
function extractPathTokens(taskText: string): string[] {
  const out: string[] = [];
  for (const raw of taskText.slice(0, MAX_STATE_CHARS).split(/[\s"'`()]+/)) {
    const tok = raw.replace(/[,.:;)\]]+$/, "");
    if (!tok) continue;
    const base = tok.slice(tok.lastIndexOf("/") + 1);
    if (tok.includes("/") || /^[^.]+\.[A-Za-z0-9_-]+$|^\..+\.[A-Za-z0-9_-]+$/.test(base) || EXTENSIONLESS_NAMES.has(base)) out.push(tok);
  }
  return out;
}

/** Detect skills whose route-paths match path-like task tokens or top-level files of repoRoot. */
function detectLanguages(
  taskText: string,
  repoRoot: string,
  routeIndex: Map<string, RouteIndexEntry>,
): string[] {
  const detected = new Set<string>();
  const entries = [...routeIndex].filter(([, r]) => r.paths);
  const tokens = extractPathTokens(taskText);
  for (const [name, r] of entries) {
    if (tokens.some((t) => matchPath(r.paths!, t))) detected.add(name);
  }
  try {
    const files = readdirSync(repoRoot, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name);
    for (const [name, r] of entries) {
      if (detected.has(name)) continue;
      if (files.some((f) => matchPath(r.paths!, f))) detected.add(name);
    }
  } catch { /* repo dir unreadable — skip top-level detection */ }
  return [...detected];
}

// ── Catalog ─────────────────────────────────────────────────────────

interface CatalogEntry {
  name: string;
  description: string;
  location: string;
  body: string;
  routePrompt?: string;
  routePaths?: string;
  routeCommands?: string;
  manual: boolean;
  /** Top-level frontmatter `type` (process, design, ...); undefined when absent. */
  type?: string;
  /** Compiled route-prompt matcher; undefined when absent or invalid. */
  keywords?: RegExp;
}

function parseFrontmatter(text: string, key: string): string {
  const m = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n/);
  if (!m) return "";
  const lines = m[1].split("\n");
  for (let i = 0; i < lines.length; i++) {
    const mm = lines[i].match(new RegExp(`^${key}:\\s*(.*)`));
    if (!mm) continue;
    let v = mm[1].trim();
    if (v === ">" || v === "|" || v === ">-" || v === "|-" || v === ">+" || v === "|+") {
      const fold = v.startsWith(">");
      const body: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() && !lines[j].startsWith(" ") && !lines[j].startsWith("\t")) break;
        body.push(lines[j].trim());
      }
      return body.filter(Boolean).join(fold ? " " : "\n").trim();
    }
    if (!v) return "";
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    return v.replace(/\\"/g, '"');
  }
  return "";
}

const KEY_RE = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):(?:\s+(.*)|\s*)$/;
const BLOCK_RE = /^([>|])([+-]?)$/;

function fmScalar(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') {
    return v.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  if (v.length >= 2 && v[0] === "'" && v[v.length - 1] === "'") {
    return v.slice(1, -1).replace(/''/g, "'");
  }
  return v;
}

function fmIndent(line: string): number {
  return line.length - line.replace(/^[ \t]+/, "").length;
}

/**
 * Parse the leading frontmatter block into an object: top-level scalars and
 * block scalars, one nesting level under `metadata:` (string values), and
 * `disable-model-invocation` as a boolean. Problems land in `errors`.
 */
function parseFrontmatterFull(text: string): Record<string, any> {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length === 0 || lines[0].trim() !== "---") return {};
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") { end = i; break; }
  }
  if (end < 0) return {};
  const body = lines.slice(1, end);
  const result: Record<string, any> = {};
  const errors: string[] = [];
  let i = 0;
  while (i < body.length) {
    const line = body[i];
    if (!line.trim() || line.trimStart().startsWith("#") || fmIndent(line) > 0) { i++; continue; }
    const m = line.match(KEY_RE);
    if (!m) { i++; continue; }
    const key = m[1];
    const val = (m[2] ?? "").trim();
    i++;
    const block: string[] = [];
    while (i < body.length && (!body[i].trim() || fmIndent(body[i]) > 0)) { block.push(body[i]); i++; }
    while (block.length && !block[block.length - 1].trim()) block.pop();
    const bm = val.match(BLOCK_RE);
    if (bm) {
      const [, style, chomp] = bm;
      const items = block.map((b) => b.trim());
      let out: string;
      if (style === ">") {
        const paras: string[] = [];
        let cur: string[] = [];
        for (const it of items) {
          if (it) cur.push(it);
          else if (cur.length) { paras.push(cur.join(" ")); cur = []; }
        }
        if (cur.length) paras.push(cur.join(" "));
        out = paras.join("\n");
      } else {
        out = items.join("\n");
      }
      result[key] = chomp === "-" ? out : out + "\n";
    } else if (key === "metadata" && !val) {
      const meta: Record<string, string> = {};
      let base: number | null = null;
      for (const b of block) {
        if (!b.trim() || b.trimStart().startsWith("#")) continue;
        const ind = fmIndent(b);
        if (base === null) base = ind;
        const s = b.trim();
        if (ind > base || s.startsWith("- ")) {
          errors.push(`metadata: unsupported nested value: '${s}'`);
          continue;
        }
        const km = s.match(KEY_RE);
        if (!km) { errors.push(`metadata: cannot parse line: '${s}'`); continue; }
        const mk = km[1];
        const mv = (km[2] ?? "").trim();
        if (!mv || "[{".includes(mv[0]) || BLOCK_RE.test(mv)) {
          errors.push(`metadata.${mk}: value must be a string`);
          continue;
        }
        meta[mk] = fmScalar(mv);
      }
      result[key] = meta;
    } else if (!val) {
      result[key] = "";
    } else if (key === "disable-model-invocation") {
      const low = val.toLowerCase();
      if (low === "true" || low === "false") result[key] = low === "true";
      else errors.push(`${key}: expected true or false`);
    } else {
      result[key] = fmScalar(val);
    }
  }
  if (errors.length) result.errors = errors;
  return result;
}

// ── Route-prompt keywords ───────────────────────────────────────────

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&");
}

/**
 * Compile a space-separated keyword spec. Whole word, case-insensitive;
 * `*` = any text, `-` = hyphen or space. Throws on an empty spec or a word
 * made only of `*` and `-`.
 */
function compileKeywords(spec: string): RegExp {
  const words = typeof spec === "string" ? spec.split(/\s+/).filter(Boolean) : [];
  if (words.length === 0) throw new Error("empty keyword spec");
  const wordChar = /^[\p{L}\p{N}_*]$/u;
  const pats = words.map((w) => {
    if (!w.replace(/[*-]/g, "")) throw new Error(`invalid keyword: ${JSON.stringify(w)}`);
    const chars = [...w];
    const pre = wordChar.test(chars[0]) ? "(?<![\\w-])" : "";
    const post = wordChar.test(chars[chars.length - 1]) ? "(?![\\w-])" : "";
    const body = chars
      .map((ch) => (ch === "*" ? "[\\s\\S]*" : ch === "-" ? "[- ]" : escapeRegexChar(ch)))
      .join("");
    return `(?:${pre}${body}${post})`;
  });
  return new RegExp(pats.join("|"), "i");
}

const _routeWarned = new Set<string>();

function loadCatalog(catalogDir?: string): Map<string, CatalogEntry> {
  const dir = catalogDir ?? expandTilde(_config.catalog);
  const catalog = new Map<string, CatalogEntry>();
  const invalid: string[] = [];
  try {
    for (const name of readdirSync(dir).sort()) {
      const loc = join(dir, name, "SKILL.md");
      if (!existsSync(loc)) continue;
      try {
        const body = readFileSync(loc, "utf-8");
        const desc = parseFrontmatter(body, "description");
        const fm = parseFrontmatterFull(body);
        const meta: Record<string, string> = fm.metadata && typeof fm.metadata === "object" ? fm.metadata : {};
        const entry: CatalogEntry = {
          name, description: desc, location: loc, body,
          routePrompt: meta["route-prompt"],
          routePaths: meta["route-paths"],
          routeCommands: meta["route-commands"],
          manual: fm["disable-model-invocation"] === true,
          type: typeof fm.type === "string" && fm.type.trim() ? fm.type.trim() : undefined,
        };
        if (entry.routePrompt !== undefined) {
          try {
            entry.keywords = compileKeywords(entry.routePrompt);
          } catch {
            invalid.push(name);
          }
        }
        catalog.set(name, entry);
      } catch { /* skip unreadable */ }
    }
  } catch { /* catalog dir missing */ }
  const fresh = invalid.filter((n) => !_routeWarned.has(n));
  if (fresh.length) {
    for (const n of fresh) _routeWarned.add(n);
    console.warn(`[skill-router] invalid route-prompt ignored for: ${fresh.join(", ")}`);
  }
  return catalog;
}

// ── Route-paths / route-commands matchers ───────────────────────────

function globToRegex(glob: string): RegExp {
  const out: string[] = [];
  const esc = (c: string) => c.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&");
  let i = 0;
  const n = glob.length;
  while (i < n) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob.startsWith("**/", i)) { out.push("(?:.*/)?"); i += 3; }
      else if (glob.startsWith("**", i)) { out.push(".*"); i += 2; }
      else { out.push("[^/]*"); i += 1; }
    } else if (ch === "?") {
      out.push("[^/]"); i += 1;
    } else if (ch === "[") {
      let j = i + 1;
      if (j < n && (glob[j] === "!" || glob[j] === "^")) j++;
      if (j < n && glob[j] === "]") j++;
      while (j < n && glob[j] !== "]") j++;
      if (j >= n) { out.push(esc(ch)); i += 1; }
      else {
        let inner = glob.slice(i + 1, j);
        const neg = inner[0] === "!" || inner[0] === "^";
        if (neg) inner = inner.slice(1);
        inner = inner.replace(/\\/g, "\\\\");
        if (inner.startsWith("]")) inner = "\\" + inner;
        inner = inner.replace(/\[/g, "\\[");
        out.push("[" + (neg ? "^" : "") + inner + "]");
        i = j + 1;
      }
    } else {
      out.push(esc(ch)); i += 1;
    }
  }
  return new RegExp("^" + out.join("") + "$", "s");
}

/** Compile a space-separated glob spec. Throws on an empty spec. */
function compileGlobs(spec: string): RegExp[] {
  const words = typeof spec === "string" ? spec.split(/\s+/).filter(Boolean) : [];
  if (words.length === 0) throw new Error("empty glob spec");
  return words.map(globToRegex);
}

/** Match a path against compiled globs; root-relative when under root, else every suffix. */
function matchPath(globs: RegExp[], path: string, root?: string): boolean {
  if (root) {
    const prefix = root.replace(/\/+$/, "") + "/";
    if (path.startsWith(prefix)) {
      const rel = path.slice(prefix.length);
      return globs.some((r) => r.test(rel));
    }
  }
  const cands = [path];
  for (let i = 0; i < path.length; i++) if (path[i] === "/") cands.push(path.slice(i + 1));
  return globs.some((r) => cands.some((c) => r.test(c)));
}

/** Resolve a tool path like pi's resolveToCwd and locate the enclosing git root. */
function resolveToolPath(rawPath: string, cwd: string): { abs: string; root?: string; rel?: string } {
  let p = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
  p = p.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  if (p === "~") p = homedir();
  else if (p.startsWith("~/")) p = join(homedir(), p.slice(2));
  const abs = resolvePath(cwd, p);
  let dir = dirname(abs);
  for (;;) {
    if (existsSync(join(dir, ".git"))) {
      const rel = abs.slice(dir.length).replace(/^\/+/, "");
      return { abs, root: dir, rel };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { abs };
}

const QUOTE_MARK = "\u0001";
const REDIRECT_RE = /(\d*)(&>>?|>>?\|?)\s*(&?[^\s;&|<>()]*)/g;

/** Raw file-write targets in a bash command, each with the plain `cd` dirs preceding it. */
function bashWrites(command: string): Array<{ target: string; cds: string[] }> {
  const out: Array<{ target: string; cds: string[] }> = [];
  const stripped = stripShellNonCommands(command, QUOTE_MARK).replace(/>\|/g, ">");
  const cds: string[] = [];
  const add = (t: string) => {
    // shortcut: quoted targets (contents stripped) are skipped
    if (!t || t.includes(QUOTE_MARK) || t.startsWith("/dev/")) return;
    out.push({ target: t, cds: [...cds] });
  };
  for (const seg0 of stripped.split(/[;\n]|&&|\|\||\|/)) {
    for (const sub of seg0.split(/\(/)) {
      const seg = sub.trim();
      if (!seg) continue;
      const redirs: string[] = [];
      const body = seg.replace(REDIRECT_RE, (_m, fd: string, _op: string, tgt: string) => {
        if (!fd && !tgt.startsWith("&")) redirs.push(tgt);
        return " ";
      });
      const toks = stripCommandPrefixes(body.trim()).split(/\s+/).filter(Boolean);
      const cmdName = toks[0];
      if (cmdName === "cd" && toks.length === 2 && !redirs.length) {
        if (!toks[1].includes(QUOTE_MARK)) cds.push(toks[1]);
        continue;
      }
      if (cmdName === "tee") {
        for (const t of toks.slice(1)) if (!t.startsWith("-")) add(t);
      } else if (cmdName === "sed") {
        let inPlace = false;
        let scriptGiven = false;
        const args: string[] = [];
        const rest = toks.slice(1);
        for (let k = 0; k < rest.length; k++) {
          const t = rest[k];
          if (t === "--") { args.push(...rest.slice(k + 1)); break; }
          if (t === "-e" || t === "-f" || t === "--expression" || t === "--file") { scriptGiven = true; k++; continue; }
          if (t.startsWith("--expression=") || t.startsWith("--file=")) { scriptGiven = true; continue; }
          if (t === "--in-place" || t.startsWith("--in-place=")) { inPlace = true; continue; }
          if (t.startsWith("--")) continue;
          if (/^-[A-Za-z]+/.test(t) || t.startsWith("-i")) {
            if (/^-[A-Za-z]*i/.test(t)) inPlace = true;
            continue;
          }
          args.push(t);
        }
        if (inPlace) for (const t of args.slice(scriptGiven ? 0 : 1)) add(t);
      }
      for (const r of redirs) add(r);
    }
  }
  return out;
}

/** Raw file-write targets (redirects, tee, sed -i) in a bash command. */
function bashWriteTargets(command: string): string[] {
  return bashWrites(command).map((w) => w.target);
}

/** bashWriteTargets resolved against cwd, following leading plain `cd` segments. */
function bashWriteAbsTargets(command: string, cwd: string): Array<ReturnType<typeof resolveToolPath>> {
  return bashWrites(command).map((w) => {
    let dir = cwd;
    for (const c of w.cds) dir = resolveToolPath(c, dir).abs;
    return resolveToolPath(w.target, dir);
  });
}

interface CommandMatcher { regexes: RegExp[] }

/** Compile route-commands keywords (`-` = hyphen or whitespace, `*` = any text). */
function compileCommands(spec: string): CommandMatcher {
  const words = typeof spec === "string" ? spec.split(/\s+/).filter(Boolean) : [];
  if (words.length === 0) throw new Error("empty command spec");
  const regexes = words.map((w) => {
    if (!w.replace(/[*-]/g, "")) throw new Error(`invalid command keyword: ${JSON.stringify(w)}`);
    const body = [...w]
      .map((ch) => (ch === "*" ? ".*" : ch === "-" ? "[-\\s]" : escapeRegexChar(ch)))
      .join("");
    return new RegExp("^" + body + "(?:\\s|$)", "is");
  });
  return { regexes };
}

/** True when any command-position segment starts with a command keyword. */
function matchCommand(matcher: CommandMatcher, command: string): boolean {
  for (const seg of commandSegments(command)) {
    const s = stripCommandPrefixes(seg);
    if (matcher.regexes.some((r) => r.test(s))) return true;
  }
  return false;
}

interface RouteIndexEntry { paths?: RegExp[]; commands?: CommandMatcher }

function buildRouteIndex(catalog: Map<string, CatalogEntry>): Map<string, RouteIndexEntry> {
  const index = new Map<string, RouteIndexEntry>();
  const bad: string[] = [];
  for (const [name, e] of catalog) {
    if (e.manual) continue;
    const item: RouteIndexEntry = {};
    if (e.routePaths !== undefined) {
      try { item.paths = compileGlobs(e.routePaths); } catch { bad.push(`${name}:route-paths`); }
    }
    if (e.routeCommands !== undefined) {
      try { item.commands = compileCommands(e.routeCommands); } catch { bad.push(`${name}:route-commands`); }
    }
    if (item.paths || item.commands) index.set(name, item);
  }
  const fresh = bad.filter((n) => !_routeWarned.has(n));
  if (fresh.length) {
    for (const n of fresh) _routeWarned.add(n);
    console.warn(`[skill-router] invalid route key ignored for: ${fresh.join(", ")}`);
  }
  return index;
}

// ── Named-skill regex builder (same semantics as the Python reference) ───────

function buildNameRegex(name: string): RegExp {
  // Escape regex special chars, then replace every hyphen with [- ] so
  // "git-pr" matches both "git-pr" and "git pr" (mirrors Python
  // re.escape(n).replace('\\-', '[- ]')).
  const escaped = name
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/-/g, "[- ]");
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, "i");
}

// ── Explicit-turn detection (mirrors inject_eval.py explicit_skills) ─

function isExplicitTurn(text: string, catalogNames: Set<string>): boolean {
  if (text.includes("<skill") || text.includes("SKILL.md")) return true;
  if (/(?:^|\s)\/skill:[\w-]/.test(text)) return true;
  const first = text.trim().split(/\s+/)[0];
  if (first) {
    const bare = first.replace(/^\//, "");
    if (catalogNames.has(bare)) return true;
  }
  return false;
}

// ── Rule scoring ────────────────────────────────────────────────────

function scorePrompt(
  text: string,
  catalogNames: string[],
  _catalogNameSet: Set<string> | undefined,
  catalog: Map<string, CatalogEntry>,
): Map<string, number> {
  const scores = new Map<string, number>();
  const truncated = text.slice(0, MAX_STATE_CHARS);

  // Named-skill rule: catalog name found in prompt → 1.0
  for (const name of catalogNames) {
    if (catalog.get(name)?.manual) continue;
    if (buildNameRegex(name).test(truncated)) {
      scores.set(name, SCORE_NAMED);
    }
  }

  // Route-prompt rule: frontmatter keywords → 0.75 (manual skills never scored)
  for (const name of catalogNames) {
    const entry = catalog.get(name);
    if (!entry || entry.manual || !entry.keywords) continue;
    if (!scores.has(name) && entry.keywords.test(truncated)) {
      scores.set(name, SCORE_ROUTE_PROMPT);
    }
  }

  return scores;
}

// ── Selection (mirrors inject_eval.py pick) ─────────────────────────

function selectSkills(
  scores: Map<string, number>,
  inContext: Set<string>,
  maxSkills?: number,
): Array<{ name: string; score: number }> {
  const topK = maxSkills ?? _config.maxSkillsPerTurn;
  const ranked = [...scores.entries()]
    .filter(([, v]) => v >= MIN_SCORE)
    .sort((a, b) => b[1] - a[1] || (b[0] > a[0] ? 1 : b[0] < a[0] ? -1 : 0))
    .slice(0, topK);
  return ranked
    .filter(([n]) => !inContext.has(n))
    .map(([name, score]) => ({ name, score }));
}

// ── In-context skill detection ──────────────────────────────────────
//
// Pi 0.84.2 entry shapes (from session-manager.js):
//
// Router injections (via before_agent_start → result.message):
//   { type: "custom_message", customType: "skill-router",
//     content: "<skill name=\"...\">...</skill>", display: false, details: ... }
//   The content string contains <skill name="..."> tags with the skill bodies.
//   No `data` field — the session stores customType, content, display, details.
//
// Decision entries (via pi.appendEntry):
//   { type: "custom", customType: "skill-router-decision",
//     data: { hits, inContext, injected, explicit } }
//   These are NOT in context (they are metadata entries).
//
// User messages:
//   { type: "message", message: { role: "user",
//     content: [{ type: "text", text: "..." }] } }
//
// Assistant tool calls:
//   { type: "message", message: { role: "assistant",
//     content: [{ type: "toolCall", name: "read",
//                  arguments: { path: "..." } }, ...] } }
//
// Compaction:
//   { type: "compaction", summary: "...", firstKeptEntryId: "...", ... }
//   buildContextEntries() applies the compaction cut.

function skillsInContext(entries: any[]): Set<string> {
  const names = new Set<string>();
  for (const entry of entries) {
    if (!entry) continue;

    // Router custom_message entries: parse <skill name="..."> from content
    if (entry.type === "custom_message" && entry.customType === CUSTOM_TYPE) {
      const content = typeof entry.content === "string" ? entry.content : "";
      for (const match of content.matchAll(/<skill name="([^"]+)"/g)) {
        names.add(match[1]);
      }
      continue;
    }

    // Message entries (user, assistant, toolResult)
    if (entry.type === "message" && entry.message) {
      const msg = entry.message;

      // Assistant tool calls: detect SKILL.md reads
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === "toolCall") {
            const args = block.arguments ?? block.input ?? {};
            const path = typeof args === "string" ? args : args.path ?? "";
            const m = path.match(/skill-profiles\/[^/]+\/([^/]+)\/SKILL\.md/);
            if (m) names.add(m[1]);
          }
        }
      }

      // User messages: detect /skill: and <skill name="..."> references
      if (msg.role === "user") {
        const textParts: string[] = [];
        if (typeof msg.content === "string") {
          textParts.push(msg.content);
        } else if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (typeof block === "string") textParts.push(block);
            else if (block?.type === "text" && typeof block.text === "string") {
              textParts.push(block.text);
            }
          }
        }
        for (const text of textParts) {
          for (const match of text.matchAll(/<skill name="([^"]+)"/g)) {
            names.add(match[1]);
          }
          for (const match of text.matchAll(/\/skill:([\w-]+)/g)) {
            names.add(match[1]);
          }
        }
      }

      // toolResult messages: detect the git-commit skill marker.
      // Only count when isError === true and the text *starts with* the
      // marker (a model could echo the marker in a successful result).
      if (msg.role === "toolResult" && msg.isError === true && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === "text" && typeof block.text === "string") {
            if (block.text.startsWith(GIT_COMMIT_SKILL_MARKER)) {
              names.add("git-commit");
            } else if (block.text.startsWith(SKILLS_CALL_MARKER)) {
              const first = block.text.slice(SKILLS_CALL_MARKER.length).split("\n", 1)[0];
              for (const n of first.split(",")) {
                const name = n.trim();
                if (name) names.add(name);
              }
            }
          }
        }
      }
    }
  }
  return names;
}

// ── Injection message format ────────────────────────────────────────

function formatSkillMessage(entry: CatalogEntry): string {
  const baseDir = dirname(entry.location);
  return `<skill name="${entry.name}" location="${entry.location}">\nReferences are relative to ${baseDir}.\n\n${entry.body}\n</skill>`;
}

// ── Names-only skill list ───────────────────────────────────────────

function buildNamesOnlyList(catalog: Map<string, CatalogEntry>): string {
  const names = [...catalog.values()].filter((e) => !e.manual).map((e) => e.name).sort();
  const root = expandTilde(_config.catalog);
  // Pick a real example skill name for the path pattern
  const exampleName = names.includes("git-commit") ? "git-commit" : (names[0] ?? "example");
  // Leading empty strings produce "\n\n" after join("\n"), separating this
  // block from whatever precedes it when spliced into the system prompt.
  const lines: string[] = [
    "",
    "",
    "The following skills provide specialized instructions for specific tasks. When a skill name matches the task you are doing, read the SKILL.md at the listed location to load the full instructions. When a SKILL.md references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
    "",
    `Each skill is at ${root}/<skill>/SKILL.md, for example ${root}/${exampleName}/SKILL.md. Skills:`,
  ];
  // Wrap at ~80 columns
  let buf = "  ";
  for (let i = 0; i < names.length; i++) {
    const piece = (buf === "  " ? "" : ", ") + names[i];
    if (buf.length > 2 && buf.length + piece.length > 80) {
      lines.push(`${buf},`);
      buf = `  ${names[i]}`;
    } else {
      buf += piece;
    }
  }
  if (buf.length > 2) lines.push(buf);
  return lines.join("\n");
}

// ── System prompt transform ─────────────────────────────────────────

function replaceSkillsBlock(prompt: string, namesOnlyBlock: string): string {
  // Strategy: detect and replace whichever form is present.
  // Form 1: Pi's verbose <available_skills>...</available_skills> XML block, including its
  // preamble. Pi <=0.98 put two newlines before the preamble; 0.99 renders it trimmed inside
  // a <skills> section, so a single newline precedes it.
  const xmlMatch = prompt.match(
    /\n+The following skills provide specialized instructions[\s\S]*?<\/available_skills>/,
  );
  if (xmlMatch) {
    return prompt.replace(xmlMatch[0], namesOnlyBlock);
  }

  // Form 2: pi-cache-optimizer's compressed "Skills under ..." or "Each skill is at ..." form
  // (preamble + grouped name lists)
  const compressedMatch = prompt.match(
    /\n+The following skills provide specialized instructions[\s\S]*?(?=\n\n(?!(?:Skills under |Each skill is at ))|\n<\/skills>|$)/,
  );
  if (compressedMatch) {
    return prompt.replace(compressedMatch[0], namesOnlyBlock);
  }

  // No recognized skill block — append our list
  return prompt + namesOnlyBlock;
}

// ── Context entry retrieval ─────────────────────────────────────────

/**
 * Get the compaction-aware context entries from the session manager.
 * Uses buildContextEntries() which respects compaction cuts, falling
 * back to getBranch() if the method is unavailable.
 */
function getContextEntries(ctx: any): any[] {
  const sm = ctx?.sessionManager;
  if (!sm) return [];
  // Prefer buildContextEntries (compaction-aware)
  if (typeof sm.buildContextEntries === "function") {
    return sm.buildContextEntries();
  }
  // Fallback: getBranch returns the full path (no compaction cut)
  if (typeof sm.getBranch === "function") {
    return sm.getBranch();
  }
  return [];
}

// ── Kev filter ──────────────────────────────────────────────────────

interface KevResult {
  ok: boolean;
  probs: Record<string, number>; // skill → p
}

/** The slice of ctx.modelRegistry that skill-router uses. */
interface DeciderRegistry {
  findOfType(type: "classifier", provider: string, modelId: string): unknown;
  classify(model: any, context: any, options?: { signal?: AbortSignal }): Promise<any>;
}

const DECIDER_PROVIDER = "decider";
const DECIDER_MODEL_ID = "default";

/** Reject when `signal` fires, so a classify that ignores the signal still cannot outlive the budget. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Query Kev with a pre-built state string, through the pi decision model
 * decider/default (registered by the decider extension). This is the single
 * implementation; queryKev (below) builds the state and delegates here.
 * Throws on anything that should trigger the rules fallback.
 */
async function queryKevWithState(
  hits: Map<string, number>,
  catalog: Map<string, CatalogEntry>,
  state: string,
  cfg: RouterConfig,
  registry: DeciderRegistry | undefined,
): Promise<KevResult> {
  if (hits.size === 0) return { ok: true, probs: {} };

  const model = registry?.findOfType?.("classifier", DECIDER_PROVIDER, DECIDER_MODEL_ID);
  if (!registry || !model) throw new Error(`model ${DECIDER_PROVIDER}/${DECIDER_MODEL_ID} is not registered`);

  const questions: Record<string, any> = {};
  for (const [name] of hits) {
    const entry = catalog.get(name);
    const desc = entry?.description ?? "";
    questions[name] = {
      type: "bool",
      instructions: `Would a careful coding agent load the \`${name}\` skill before handling this request? Skill description: ${desc}`,
      criteria: {
        true: "The request's task clearly matches this skill's stated purpose",
        false: "The skill is unrelated or only tangential to the request",
      },
    };
  }

  const signal = AbortSignal.timeout(cfg.timeoutMs);
  const result = await raceAbort(
    registry.classify(model, { state: state as any, questions }, { signal }),
    signal,
  );
  if (result?.stopReason !== "stop") {
    throw new Error(`decider ${result?.stopReason ?? "returned no result"}${result?.errorMessage ? `: ${result.errorMessage}` : ""}`);
  }

  const probs: Record<string, number> = {};
  for (const [name] of hits) {
    const p = result.answers?.[name]?.probability;
    if (typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1) {
      probs[name] = p;
    } else {
      throw new Error(`invalid probability for ${name}: ${JSON.stringify(p)}`);
    }
  }
  return { ok: true, probs };
}

/** Convenience wrapper: builds the state string from cwd + prompt, then calls queryKevWithState. */
async function queryKev(
  hits: Map<string, number>,
  catalog: Map<string, CatalogEntry>,
  prompt: string,
  cfg: RouterConfig,
  registry: DeciderRegistry | undefined,
): Promise<KevResult> {
  const cwd = process.cwd().replace(process.env.HOME ?? "", "~");
  const state = `Working directory: ${cwd}\nUser request:\n${prompt.slice(0, 2000)}`;
  return queryKevWithState(hits, catalog, state, cfg, registry);
}

// ── Selection with Kev scores ───────────────────────────────────────

/**
 * Select skills using Kev probabilities. `ruleHitNames` is the set of
 * skill names that matched rules — their rule scores are intentionally
 * ignored because Kev’s p replaces them (same as the evaluation harness).
 */
function selectSkillsWithKev(
  ruleHitNames: ReadonlySet<string>,
  kevProbs: Record<string, number>,
  inContext: Set<string>,
  threshold: number,
  maxSkills: number,
): Array<{ name: string; score: number }> {
  const entries: Array<{ name: string; score: number }> = [];
  for (const name of ruleHitNames) {
    const p = kevProbs[name] ?? 0;
    if (p < threshold) continue;
    entries.push({ name, score: 1.0 + p });
  }
  entries.sort((a, b) => b.score - a.score || (b.name > a.name ? 1 : b.name < a.name ? -1 : 0));
  return entries
    .slice(0, maxSkills)
    .filter(({ name }) => !inContext.has(name));
}

// ── Kev-then-rules fallback helper ──────────────────────────────────

interface KevFallbackResult {
  toInject: Array<{ name: string; score: number }>;
  kevStatus: "ok" | "failed" | "skipped";
  probs: Record<string, number>;
}

/**
 * Try Kev filter on rule hits; on any failure fall back to rules-only.
 * Used by both before_agent_start and routeSubagentSkills.
 */
async function kevThenRules(
  hits: Map<string, number>,
  catalog: Map<string, CatalogEntry>,
  state: string,
  inContext: Set<string>,
  cfg: RouterConfig,
  registry: DeciderRegistry | undefined,
): Promise<KevFallbackResult> {
  try {
    const kev = await queryKevWithState(hits, catalog, state, cfg, registry);
    return {
      toInject: selectSkillsWithKev(
        new Set(hits.keys()), kev.probs, inContext,
        cfg.threshold, cfg.maxSkillsPerTurn,
      ),
      kevStatus: "ok",
      probs: kev.probs,
    };
  } catch (e: any) {
    if (!_kevWarnFired) {
      _kevWarnFired = true;
      console.warn(`[skill-router] Kev decider unavailable (${e?.message ?? "error"}); using rules-only selection`);
    }
    return {
      toInject: selectSkills(hits, inContext),
      kevStatus: "failed",
      probs: {},
    };
  }
}

// ── Child roles ─────────────────────────────────────────────────────

/** True when the role table lets `role` receive this skill. Unknown roles, no role and untyped skills pass. */
function skillAllowedForRole(entry: CatalogEntry | undefined, role: string | undefined, cfg: RouterConfig): boolean {
  if (!role || !entry?.type) return true;
  const table = cfg.roleTypes;
  if (!table || !Object.prototype.hasOwnProperty.call(table, role)) return true;
  return table[role].includes(entry.type);
}

/** Drop hits the role may not receive. Mutates and returns `hits`. */
function dropDisallowedHits(
  hits: Map<string, number>,
  catalog: Map<string, CatalogEntry>,
  roles: Iterable<string>,
  cfg: RouterConfig,
): Map<string, number> {
  const list = [...roles];
  if (list.length === 0) return hits;
  for (const name of [...hits.keys()]) {
    if (!list.every((r) => skillAllowedForRole(catalog.get(name), r, cfg))) hits.delete(name);
  }
  return hits;
}

/**
 * Role of the child session this before_agent_start runs in, or undefined for
 * the main session and for roles outside the table. Sources:
 *  - workflow agent() children: the prompt carries `Task label: <label>` (labels
 *    are `<agentType>:<id>...` in the orchestrator scripts) or, for an agentType
 *    with no profile, `Act as workflow subagent type: <agentType>`; the persisted
 *    session name is `workflow:<runId> <label>`.
 *  - pi-subagents children: the session name is `<agent>` or `<agent>: <excerpt>`.
 * Only names in the role table count.
 */
function resolveChildRole(prompt: string, sessionName: string | undefined, cfg: RouterConfig): string | undefined {
  const table = cfg.roleTypes;
  if (!table) return undefined;
  const known = (c: string | undefined): string | undefined =>
    c && Object.prototype.hasOwnProperty.call(table, c) ? c : undefined;
  const head = (s: string) => s.match(/^[^\s:]+/)?.[0];
  const label = prompt.match(/^Task label: *(\S.*)$/m)?.[1];
  const agentType = prompt.match(/^Act as workflow subagent type: *(\S+)/m)?.[1];
  const name = sessionName?.trim();
  const wf = name?.match(/^workflow:\S+ +(.+)$/)?.[1];
  return known(label && head(label)) ?? known(agentType) ?? known(wf && head(wf)) ?? known(name && head(name));
}

// ── Subagent task routing ───────────────────────────────────────────

/** Collect every object carrying a string `task` from single, tasks[] and chain (incl. parallel) shapes. */
function collectSubagentTasks(input: any): any[] {
  const out: any[] = [];
  const add = (t: any) => { if (t && typeof t.task === "string") out.push(t); };
  if (!input || typeof input !== "object") return out;
  add(input);
  if (Array.isArray(input.tasks)) input.tasks.forEach(add);
  if (Array.isArray(input.chain)) {
    for (const step of input.chain) {
      if (Array.isArray(step?.parallel)) step.parallel.forEach(add);
      else add(step);
    }
  }
  return out;
}

/** Normalize a subagent `skill` value (array or CSV string) to a name list. */
function existingSkillNames(skill: unknown): string[] {
  if (Array.isArray(skill)) return skill.filter((x): x is string => typeof x === "string");
  if (typeof skill === "string") return skill.split(",").map((x) => x.trim()).filter(Boolean);
  return [];
}

/**
 * Route a subagent call: score all task texts first, then query Kev concurrently
 * (one request per task-with-hits, all in parallel via Promise.allSettled),
 * so total wall-clock is bounded by ~1× timeoutMs rather than N× timeoutMs.
 * Picked skill names are merged into the top-level `skill` field (which
 * subagent only supports call-wide); `skill: false` is left alone.
 */
async function routeSubagentSkills(
  input: any,
  catalog: Map<string, CatalogEntry>,
  catalogNames: string[],
  catalogNameSet: Set<string>,
  pi: ExtensionAPI,
  ctx: any,
): Promise<void> {
  if (!input || typeof input !== "object" || input.skill === false) return;
  const tasks = collectSubagentTasks(input);
  const existing = existingSkillNames(input.skill);
  // Snapshot before routing: `existing` grows as picks are written, but
  // per-task dedupe must only see skills that were present up front.
  const initialSkills = [...existing];
  const cwdRaw = ctx?.cwd ?? process.cwd();
  const cwd = cwdRaw.replace(process.env.HOME ?? "", "~");

  // The `skill` field is call-wide, so a skill is named only when every
  // restricted role in the call may receive it.
  const callRoles = new Set<string>();
  for (const t of tasks) {
    const a = typeof t.agent === "string" ? t.agent : input.agent;
    if (typeof a === "string" && _config.roleTypes && Object.prototype.hasOwnProperty.call(_config.roleTypes, a.trim())) {
      callRoles.add(a.trim());
    }
  }
  const allowedInCall = (name: string): boolean =>
    [...callRoles].every((r) => skillAllowedForRole(catalog.get(name), r, _config));

  // Phase 1: score all tasks synchronously
  interface ScoredTask {
    index: number;
    task: any;
    hits: Map<string, number>;
    alreadyPresent: Set<string>;
    state: string;
    coding: boolean;
    languages: string[];
  }
  const scored: ScoredTask[] = [];
  const subagentRouteIndex = buildRouteIndex(catalog);

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    if (!task || typeof task.task !== "string") continue;

    try {
      const taskText = task.task;
      const truncated = taskText.slice(0, MAX_STATE_CHARS);

      if (isExplicitTurn(truncated, new Set(catalog.keys()))) continue;

      const coding = isCodingTask(task);
      let languages: string[] = [];

      if (coding) {
        const repoRoot = resolveRepoRoot(taskText, cwdRaw);
        languages = detectLanguages(taskText, repoRoot, subagentRouteIndex);
      }

      const hits = dropDisallowedHits(scorePrompt(taskText, catalogNames, catalogNameSet, catalog), catalog, callRoles, _config);

      // Non-coding tasks with no hits can be skipped entirely
      if (!coding && hits.size === 0) continue;

      const alreadyPresent = new Set<string>();
      for (const name of initialSkills) alreadyPresent.add(name);
      for (const match of taskText.matchAll(/<skill name="([^"]+)"/g)) {
        alreadyPresent.add(match[1]);
      }

      const state = `Working directory: ${cwd}\nUser request:\n${truncated}`;
      scored.push({ index: i, task, hits, alreadyPresent, state, coding, languages });
    } catch {
      continue;
    }
  }

  if (scored.length === 0) return;

  // Phase 2: query Kev concurrently for all scored tasks (only for tasks with rule hits)
  const results = await Promise.allSettled(
    scored.map((s) =>
      s.hits.size > 0
        ? kevThenRules(s.hits, catalog, s.state, s.alreadyPresent, _config, ctx?.modelRegistry)
        : Promise.resolve({ toInject: [], kevStatus: "skipped" as const, probs: {} } as KevFallbackResult)
    ),
  );

  // Phase 3: apply results
  for (let j = 0; j < scored.length; j++) {
    const s = scored[j];
    const settled = results[j];
    const fb: KevFallbackResult = settled.status === "fulfilled"
      ? settled.value
      : { toInject: selectSkills(s.hits, s.alreadyPresent), kevStatus: "failed" as const, probs: {} };

    // Build final injection list
    let toInject: Array<{ name: string; score: number }>;

    if (s.coding) {
      // Coding tasks: language skills + software-design first (skip Kev), then Kev/rules picks
      const langSkills: Array<{ name: string; score: number }> = [];
      for (const lang of s.languages) {
        if (!s.alreadyPresent.has(lang) && allowedInCall(lang)) {
          langSkills.push({ name: lang, score: 2.0 }); // high score to sort first
        }
      }
      if (catalogNameSet.has("software-design") && !s.alreadyPresent.has("software-design") && allowedInCall("software-design")) {
        langSkills.push({ name: "software-design", score: 1.99 });
      }

      // Merge: language+software-design first, then Kev/rules picks, dedup
      const seen = new Set(langSkills.map((sk) => sk.name));
      const merged = [...langSkills];
      for (const sk of fb.toInject) {
        if (!seen.has(sk.name) && !s.alreadyPresent.has(sk.name)) {
          seen.add(sk.name);
          merged.push(sk);
        }
      }
      toInject = merged.slice(0, _config.maxSkillsPerTask);
    } else {
      // Non-coding tasks: same as before
      toInject = fb.toInject;
    }

    // Shadow mode: log but don't mutate
    if (_config.mode === "shadow") {
      try {
        pi.appendEntry(DECISION_ENTRY, {
          subagent: true,
          taskIndex: s.index,
          mode: "shadow" as const,
          coding: s.coding,
          languages: s.languages,
          kev: fb.kevStatus,
          probs: fb.probs,
          wouldInject: toInject.map((sk) => sk.name),
          hits: Object.fromEntries(s.hits),
        });
      } catch { /* never fail for logging */ }
      continue;
    }

    // Inject mode: merge skill names into the top-level `skill` field
    if (toInject.length === 0) continue;
    const names = toInject.map((sk) => sk.name).filter((n) => catalogNameSet.has(n) && allowedInCall(n));
    if (names.length === 0) continue;
    for (const n of names) if (!existing.includes(n)) existing.push(n);
    input.skill = [...existing];

    try {
      pi.appendEntry(DECISION_ENTRY, {
        subagent: true,
        taskIndex: s.index,
        mode: "inject" as const,
        coding: s.coding,
        languages: s.languages,
        kev: fb.kevStatus,
        probs: fb.probs,
        hits: Object.fromEntries(s.hits),
        injected: toInject.map((sk) => sk.name),
      });
    } catch { /* never fail for logging */ }
  }
}

// ── Extension entry point ───────────────────────────────────────────

let _sessionWarnFired = false;
let _kevWarnFired = false;

export default function (pi: ExtensionAPI) {
  const catalog = loadCatalog();
  const allNameSet = new Set(catalog.keys());
  const catalogNames = [...catalog.values()].filter((e) => !e.manual).map((e) => e.name);
  const catalogNameSet = new Set(catalogNames);
  const namesOnlyBlock = buildNamesOnlyList(catalog);
  const routeIndex = buildRouteIndex(catalog);
  // Skills delivered by a block earlier in the current turn (siblings in one
  // batch cannot see each other's results in the session).
  const delivered = new Set<string>();

  pi.on("turn_start", async () => { delivered.clear(); });

  // Inject skill directives and transform system prompt
  pi.on("before_agent_start", async (event, ctx) => {
    // Off mode: commit gate still active, but routing does nothing
    if (_config.mode === "off") return undefined;

    try {
      const text = event.prompt ?? "";
      const truncated = text.slice(0, MAX_STATE_CHARS);

      // Compute in-context skills from compaction-aware session entries
      let entries: any[] = [];
      try {
        entries = getContextEntries(ctx);
      } catch {
        if (!_sessionWarnFired) {
          _sessionWarnFired = true;
          console.warn("[skill-router] session context unavailable; dedup cannot work this session");
        }
      }
      const inContext = skillsInContext(entries);

      // Check for explicit turn — skip routing
      const explicit = isExplicitTurn(truncated, allNameSet);

      // Child role (workflow agent() and pi-subagents children); undefined in the main session
      let sessionName: string | undefined;
      try { sessionName = pi.getSessionName?.(); } catch { /* */ }
      const role = resolveChildRole(text, sessionName, _config);

      let hits: Map<string, number>;
      let toInject: Array<{ name: string; score: number }> = [];
      let kevStatus: "ok" | "failed" | "skipped" = "skipped";
      let kevProbs: Record<string, number> = {};

      if (explicit) {
        hits = new Map();
      } else {
        hits = scorePrompt(text, catalogNames, catalogNameSet, catalog);
        if (role) dropDisallowedHits(hits, catalog, [role], _config);

        // Kev filter: only when rules produced hits
        if (hits.size > 0) {
          const cwd = process.cwd().replace(process.env.HOME ?? "", "~");
          const state = `Working directory: ${cwd}\nUser request:\n${truncated}`;
          const fb = await kevThenRules(hits, catalog, state, inContext, _config, ctx?.modelRegistry);
          toInject = fb.toInject;
          kevStatus = fb.kevStatus;
          kevProbs = fb.probs;
        }
      }

      // Shadow mode: log decision but return nothing
      if (_config.mode === "shadow") {
        try {
          const decision = {
            mode: "shadow" as const,
            kev: kevStatus,
            probs: kevProbs,
            wouldInject: toInject.map((s) => s.name),
            hits: Object.fromEntries(hits),
            inContext: [...inContext],
            explicit,
            ...(role ? { role } : {}),
          };
          pi.appendEntry(DECISION_ENTRY, decision);
        } catch { /* never fail the turn for logging */ }
        return undefined;
      }

      // Inject mode: record decision and inject
      try {
        const decision = {
          mode: "inject" as const,
          kev: kevStatus,
          probs: kevProbs,
          hits: Object.fromEntries(hits),
          inContext: [...inContext],
          injected: toInject.map((s) => s.name),
          explicit,
          ...(role ? { role } : {}),
        };
        pi.appendEntry(DECISION_ENTRY, decision);
      } catch { /* never fail the turn for logging */ }

      // Build injection messages
      const result: any = {};

      if (toInject.length > 0) {
        const bodies = toInject
          .map((s) => catalog.get(s.name))
          .filter((e): e is CatalogEntry => !!e)
          .map(formatSkillMessage);
        if (bodies.length > 0) {
          result.message = {
            customType: CUSTOM_TYPE,
            content: bodies.join("\n\n"),
            display: false,
          };
        }
      }

      // Transform system prompt: replace skill block with names-only list
      if (event.systemPrompt) {
        result.systemPrompt = replaceSkillsBlock(event.systemPrompt, namesOnlyBlock);
      }

      return Object.keys(result).length > 0 ? result : undefined;
    } catch (err) {
      // Never break a turn
      try { console.error("[skill-router] before_agent_start error:", err); } catch { /* */ }
      return undefined;
    }
  });

  // Edit/command gate: block the first matching call, deliver skill bodies.
  // Fails open on any error.
  function editCommandGate(event: any, ctx: any): { block: true; reason: string } | undefined {
    try {
      if (_config.mode !== "inject" || routeIndex.size === 0) return undefined;
      const input = event.input ?? {};
      const cmds: string[] = [];
      let target: ReturnType<typeof resolveToolPath> | undefined;
      let bashTargets: Array<ReturnType<typeof resolveToolPath>> = [];
      if (event.toolName === "edit" || event.toolName === "write") {
        if (typeof input.path === "string") target = resolveToolPath(input.path, ctx.cwd);
        if (typeof input.then_run?.command === "string") cmds.push(input.then_run.command);
      } else if (event.toolName === "bash") {
        if (typeof input.command === "string") {
          cmds.push(input.command);
          bashTargets = bashWriteAbsTargets(input.command, ctx.cwd);
        }
      } else {
        return undefined;
      }
      const matched: string[] = [];
      for (const [name, r] of routeIndex) {
        if (!catalogNameSet.has(name)) continue;
        if (target && r.paths && matchPath(r.paths, target.abs, target.root)) { matched.push(name); continue; }
        if (r.paths && bashTargets.some((t) => matchPath(r.paths!, t.abs, t.root))) { matched.push(name); continue; }
        if (r.commands && cmds.some((c) => matchCommand(r.commands!, c))) matched.push(name);
      }
      if (matched.length === 0) return undefined;
      const inContext = skillsInContext(getContextEntries(ctx));
      const candidates = matched.filter((n) => !inContext.has(n)).sort();
      if (candidates.length === 0) return undefined;
      const cap = _config.maxSkillsPerTask;
      const fresh = candidates.filter((n) => !delivered.has(n)).slice(0, cap);
      if (fresh.length === 0) {
        return {
          block: true,
          reason: `[skill-router] ${candidates.slice(0, cap).join(", ")} delivered in a sibling call this turn; read it there, then retry.`,
        };
      }
      const bodies = fresh.map((n) => formatSkillMessage(catalog.get(n)!));
      for (const n of fresh) delivered.add(n);
      return {
        block: true,
        reason: `${SKILLS_CALL_MARKER} ${fresh.join(", ")}\nApply the skill instructions below and retry.\n\n${bodies.join("\n\n")}`,
      };
    } catch {
      return undefined;
    }
  }

  // Subagent routing + commit gate + edit/command gate
  pi.on("tool_call", async (event, ctx) => {
    // ── Subagent routing ──────────────────────────────────────────
    if (event.toolName === "subagent" && _config.mode !== "off") {
      try {
        await routeSubagentSkills(event.input, catalog, catalogNames, catalogNameSet, pi, ctx);
      } catch {
        // Never block a subagent call — leave input untouched on any error
      }
      return; // subagent calls never reach the commit gate
    }

    // ── Commit gate ──────────────────────────────────────────────
    try {
      let cmd: string | null = null;
      if (event.toolName === "bash") {
        cmd = (event.input as { command?: string }).command ?? "";
      } else if (event.toolName === "edit" || event.toolName === "write") {
        const fused = (event.input as any)?.then_run?.command;
        if (typeof fused === "string") cmd = fused;
      }
      if (!cmd || !isRealGitCommit(cmd)) return editCommandGate(event, ctx);

      // If catalog has no (non-manual) git-commit skill, the gate can never be satisfied; allow the command.
      if (!catalogNameSet.has("git-commit")) return;

      // Check if git-commit is in context from any source.
      // If session introspection throws, fail closed with a clear reason.
      let inContext: Set<string>;
      try {
        const entries = getContextEntries(ctx);
        inContext = skillsInContext(entries);
      } catch (err) {
        return {
          block: true,
          reason: `[skill-router] Cannot verify git-commit gate (${err instanceof Error ? err.message : String(err)}). Load skill:git-commit before committing.`,
        };
      }
      if (inContext.has("git-commit")) return;

      // Load the git-commit skill body into the block reason so the agent
      // can apply it and retry.  The marker MUST be at position 0 so that
      // skillsInContext (startsWith check) recognises the toolResult on retry.
      const gcEntry = catalog.get("git-commit");
      const skillBlock = gcEntry ? "\n\n" + formatSkillMessage(gcEntry) : "";

      return {
        block: true,
        reason: `${GIT_COMMIT_SKILL_MARKER}\nApply the skill instructions below and retry.${skillBlock}`,
      };
    } catch (err) {
      // Unexpected error in command parsing — fail closed
      return {
        block: true,
        reason: `[skill-router] Commit gate error: ${err instanceof Error ? err.message : String(err)}. Load skill:git-commit before committing.`,
      };
    }
  });
}

// ── Exports for testing ─────────────────────────────────────────────
export {
  parseFrontmatter,
  buildNameRegex,
  isExplicitTurn,
  scorePrompt,
  selectSkills,
  selectSkillsWithKev,
  skillsInContext,
  formatSkillMessage,
  buildNamesOnlyList,
  replaceSkillsBlock,
  getContextEntries,
  loadCatalog,
  loadConfig,
  skillAllowedForRole,
  resolveChildRole,
  SKILL_TYPES,
  expandTilde,
  queryKev,
  queryKevWithState,
  kevThenRules,
  routeSubagentSkills,
  stripShellNonCommands,
  bashWriteTargets,
  bashWriteAbsTargets,
  isRealGitCommit,

  isCodingTask,
  detectLanguages,
  resolveRepoRoot,
  parseFrontmatterFull,
  compileKeywords,
  compileGlobs,
  matchPath,
  resolveToolPath,
  compileCommands,
  matchCommand,
  buildRouteIndex,
  _setConfig,
  _getConfig,
  MAX_STATE_CHARS,
  SCORE_NAMED,
  SCORE_ROUTE_PROMPT,
  CUSTOM_TYPE,
  DECISION_ENTRY,
  GIT_COMMIT_SKILL_MARKER,
  SKILLS_CALL_MARKER,
};
export type { CatalogEntry, RouterConfig, KevResult, KevFallbackResult };
