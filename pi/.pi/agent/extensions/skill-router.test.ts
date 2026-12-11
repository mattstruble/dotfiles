/**
 * skill-router.test.ts — repo-local tests for skill-router extension.
 *
 * Run: npx tsx --test pi/.pi/agent/extensions/skill-router.test.ts
 *
 * Tests exercise the pure functions exported from skill-router.ts against
 * synthetic vectors. Entry shapes match Pi 0.84.2's session-manager.js:
 *
 *   custom_message (appendCustomMessageEntry, ~L866):
 *     { type: "custom_message", customType, content, display, details,
 *       id, parentId, timestamp }
 *
 *   custom (appendCustomEntry, ~L820):
 *     { type: "custom", customType, data, id, parentId, timestamp }
 *
 *   message (appendMessage, ~L766):
 *     { type: "message", id, parentId, timestamp,
 *       message: { role, content: [{ type, ... }] } }
 *
 *   compaction (appendCompaction, ~L803):
 *     { type: "compaction", summary, firstKeptEntryId, tokensBefore,
 *       id, parentId, timestamp }
 *
 * Tool calls inside assistant messages use:
 *     { type: "toolCall", id, name, arguments: { path: "..." } }
 *
 * User message content blocks use:
 *     { type: "text", text: "..." }
 */

import { describe, it } from "node:test";
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { join } from "node:path";
import * as assert from "node:assert/strict";
import skillRouter, {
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
  resolveChildRole,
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
  SCORE_NAMED,
  SCORE_ROUTE_PROMPT,
  CUSTOM_TYPE,
  DECISION_ENTRY,
  GIT_COMMIT_SKILL_MARKER,
  SKILLS_CALL_MARKER,
  type CatalogEntry,
  type RouterConfig,
} from "./skill-router.ts";

// ── Entry builders (Pi 0.84.2 shapes) ──────────────────────────────

let _nextId = 1;
function nextId(): string { return `test-${_nextId++}`; }

/** Router injection as persisted by appendCustomMessageEntry */
function makeRouterInjection(skillNames: string[], parentId?: string): any {
  const content = skillNames
    .map((n) => `<skill name="${n}" location="/path/to/${n}/SKILL.md">\nSkill body for ${n}\n</skill>`)
    .join("\n\n");
  const id = nextId();
  return {
    type: "custom_message",
    customType: CUSTOM_TYPE,
    content,
    display: false,
    details: undefined,
    id,
    parentId: parentId ?? nextId(),
    timestamp: new Date().toISOString(),
  };
}

/** Decision entry as persisted by pi.appendEntry (appendCustomEntry) */
function makeDecisionEntry(injected: string[], parentId?: string): any {
  const id = nextId();
  return {
    type: "custom",
    customType: DECISION_ENTRY,
    data: { hits: {}, inContext: [], injected, explicit: false },
    id,
    parentId: parentId ?? nextId(),
    timestamp: new Date().toISOString(),
  };
}

/** User message entry as persisted by appendMessage */
function makeUserMessage(text: string, parentId?: string): any {
  const id = nextId();
  return {
    type: "message",
    id,
    parentId: parentId ?? nextId(),
    timestamp: new Date().toISOString(),
    message: {
      role: "user",
      content: [{ type: "text", text }],
    },
  };
}

/** Assistant message with a tool call to read a file */
function makeToolCallMessage(toolName: string, path: string, parentId?: string): any {
  const id = nextId();
  return {
    type: "message",
    id,
    parentId: parentId ?? nextId(),
    timestamp: new Date().toISOString(),
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: `tooluse_${nextId()}`,
          name: toolName,
          arguments: { path },
        },
      ],
    },
  };
}

/** Compaction entry as persisted by appendCompaction */
function makeCompaction(firstKeptEntryId: string, parentId?: string): any {
  const id = nextId();
  return {
    type: "compaction",
    summary: "Session compacted.",
    firstKeptEntryId,
    tokensBefore: 50000,
    id,
    parentId: parentId ?? nextId(),
    timestamp: new Date().toISOString(),
  };
}

// ── Synthetic catalogs ──────────────────────────────────────────────

interface SynthSkill { description?: string; routePrompt?: string; routePaths?: string; routeCommands?: string; manual?: boolean; type?: string }

function makeTmpCatalog(skills: Record<string, SynthSkill>): string {
  const dir = mkdtempSync(join(tmpdir(), "skill-router-cat-"));
  for (const [name, sk] of Object.entries(skills)) {
    mkdirSync(join(dir, name));
    const lines = ["---", `name: "${name}"`, `description: "${sk.description ?? `Synthetic ${name} skill`}"`];
    if (sk.manual) lines.push("disable-model-invocation: true");
    if (sk.type) lines.push(`type: "${sk.type}"`);
    const meta: string[] = [];
    if (sk.routePrompt !== undefined) meta.push(`  route-prompt: "${sk.routePrompt}"`);
    if (sk.routePaths !== undefined) meta.push(`  route-paths: "${sk.routePaths}"`);
    if (sk.routeCommands !== undefined) meta.push(`  route-commands: "${sk.routeCommands}"`);
    if (meta.length) lines.push("metadata:", ...meta);
    lines.push("---", `# ${name}`, "");
    writeFileSync(join(dir, name, "SKILL.md"), lines.join("\n"));
  }
  return dir;
}

/** Synthetic catalog shaped like the installed one (names + keyword specs). */
const SYNTH_SKILLS: Record<string, SynthSkill> = {
  anyscale: {}, brainstorm: {},
  "git-commit": { routePrompt: "commit amend git-add stage unstage git-push" },
  "git-pr": { routePrompt: "pull-request create*pr open*pr gh-pr" },
  "software-design": { routePrompt: "implement refactor design architect write*code add*feature build*feature" },
  "test-design": { routePrompt: "write*test add*test test*coverage unit-test integration-test tdd" },
  docker: { routePrompt: "dockerfile docker-compose container build*image containerize" },
  helm: { routePrompt: "helm helm-chart values.yaml helmfile helm-template" },
  nix: { routePrompt: "nix flake.nix derivation nixos nix-darwin darwin-rebuild home-manager nixpkgs" },
  "python-design": { routePrompt: "python .py pydantic fastapi django flask pytest pyproject" },
  "api-design": { routePrompt: "api-design rest-api grpc openapi swagger resource-model endpoint-design api-spec" },
  "code-reviewer": { routePrompt: "code-review review*pr review*diff review*changes lgtm" },
  "test-driven-development": {},
  planner: { manual: true, routePrompt: "plan planning" },
};

// ── Catalog loading ─────────────────────────────────────────────────

describe("loadCatalog", () => {
  it("loads at least 40 skills from skill-profiles/all", () => {
    const catalog = loadCatalog();
    assert.ok(catalog.size >= 40, `Expected ≥40 skills, got ${catalog.size}`);
  });

  it("each entry has name, description, location, body", () => {
    const catalog = loadCatalog();
    for (const [name, entry] of catalog) {
      assert.equal(entry.name, name);
      assert.ok(entry.location.endsWith("SKILL.md"), `${name} location`);
      assert.ok(entry.body.length > 0, `${name} has body`);
    }
  });
});

// ── Frontmatter parsing ─────────────────────────────────────────────

describe("parseFrontmatter", () => {
  it("parses quoted string", () => {
    const text = '---\nname: "git-commit"\ndescription: "Commit authoring"\n---\n# Hi\n';
    assert.equal(parseFrontmatter(text, "name"), "git-commit");
    assert.equal(parseFrontmatter(text, "description"), "Commit authoring");
  });

  it("parses unquoted string", () => {
    const text = "---\nname: git-commit\n---\n# Hi\n";
    assert.equal(parseFrontmatter(text, "name"), "git-commit");
  });

  it("parses block scalar >", () => {
    const text = "---\ndescription: >\n  First line\n  second line\n---\n# Hi\n";
    assert.equal(parseFrontmatter(text, "description"), "First line second line");
  });

  it("parses block scalar |", () => {
    const text = "---\ndescription: |\n  Line one\n  Line two\n---\n# Hi\n";
    assert.equal(parseFrontmatter(text, "description"), "Line one\nLine two");
  });

  it("returns empty for missing key", () => {
    const text = "---\nname: foo\n---\n# Hi\n";
    assert.equal(parseFrontmatter(text, "description"), "");
  });
});

// ── Named-skill regex ───────────────────────────────────────────────

describe("buildNameRegex", () => {
  it("matches exact name", () => {
    const re = buildNameRegex("git-pr");
    assert.ok(re.test("open a git-pr"));
    assert.ok(re.test("use git pr please"));
  });

  it("matches /skill:name form", () => {
    const re = buildNameRegex("git-commit");
    assert.ok(re.test("/skill:git-commit"));
    assert.ok(re.test("use /git-commit"));
  });

  it("does not match as substring of longer name", () => {
    const re = buildNameRegex("nix");
    assert.ok(!re.test("nix-darwin"), "should not match nix-darwin");
    assert.ok(!re.test("nix-packaging"), "should not match nix-packaging");
    assert.ok(re.test("use nix for this"));
  });

  it("handles special regex characters", () => {
    const re = buildNameRegex("test-design");
    assert.ok(re.test("load test-design"));
    assert.ok(re.test("load test design"));
  });
});

// ── Explicit turn detection ─────────────────────────────────────────

describe("isExplicitTurn", () => {
  const names = new Set(["git-commit", "nix", "brainstorm"]);

  it("detects <skill tag", () => {
    assert.ok(isExplicitTurn('<skill name="git-commit">', names));
  });

  it("detects SKILL.md mention", () => {
    assert.ok(isExplicitTurn("read the SKILL.md file", names));
  });

  it("detects /skill: prefix", () => {
    assert.ok(isExplicitTurn("/skill:git-commit", names));
  });

  it("detects first word as catalog name", () => {
    assert.ok(isExplicitTurn("brainstorm about this idea", names));
    assert.ok(isExplicitTurn("/brainstorm about this idea", names));
  });

  it("does not flag normal prompts", () => {
    assert.ok(!isExplicitTurn("help me commit my changes", names));
  });
});

// ── Scoring ─────────────────────────────────────────────────────────

describe("scorePrompt", () => {
  const synth = loadCatalog(makeTmpCatalog(SYNTH_SKILLS));
  const names = [...synth.keys()].filter((n) => !synth.get(n)!.manual);
  const score = (t: string) => scorePrompt(t, names, undefined, synth);

  it("named-skill match scores 1.0", () => {
    const scores = score("use the git-commit skill");
    assert.equal(scores.get("git-commit"), SCORE_NAMED);
  });

  it("route-prompt keyword match scores 0.75", () => {
    const scores = score("help me commit my changes");
    assert.equal(scores.get("git-commit"), SCORE_ROUTE_PROMPT);
  });

  it("named-skill overrides route-prompt (keeps 1.0)", () => {
    const scores = score("follow git-commit and commit changes");
    assert.equal(scores.get("git-commit"), SCORE_NAMED);
  });

  it("multiple skills can match", () => {
    const scores = score("write python test coverage");
    assert.ok(scores.has("python-design"), "python-design");
    assert.ok(scores.has("test-design"), "test-design");
  });

  it("returns empty for unrelated prompt", () => {
    const scores = score("what is the weather today?");
    assert.equal(scores.size, 0);
  });
});

// ── Selection ───────────────────────────────────────────────────────

describe("selectSkills", () => {
  it("returns top 2 by score desc, name desc", () => {
    const scores = new Map([
      ["alpha", 0.75],
      ["beta", 0.75],
      ["gamma", 1.0],
    ]);
    const result = selectSkills(scores, new Set());
    assert.deepEqual(
      result.map((s) => s.name),
      ["gamma", "beta"],
    );
  });

  it("drops skills already in context", () => {
    const scores = new Map([
      ["git-commit", 1.0],
      ["software-design", 0.75],
    ]);
    const result = selectSkills(scores, new Set(["git-commit"]));
    assert.equal(result.length, 1);
    assert.equal(result[0].name, "software-design");
  });

  it("drops skills below threshold", () => {
    const scores = new Map([["alpha", 0.3]]);
    const result = selectSkills(scores, new Set());
    assert.equal(result.length, 0);
  });

  it("caps at 2", () => {
    const scores = new Map([
      ["a", 1.0], ["b", 1.0], ["c", 1.0],
    ]);
    const result = selectSkills(scores, new Set());
    assert.equal(result.length, 2);
  });
});

// ── In-context detection (Pi 0.84.2 entry shapes) ──────────────────

describe("skillsInContext", () => {
  it("detects router custom_message entries via <skill> tags in content", () => {
    const entries = [makeRouterInjection(["git-commit", "nix"])];
    const result = skillsInContext(entries);
    assert.ok(result.has("git-commit"));
    assert.ok(result.has("nix"));
  });

  it("ignores decision entries (type custom, not custom_message)", () => {
    // Decision entries are metadata, not context; must not trigger dedup
    const entries = [makeDecisionEntry(["git-commit", "nix"])];
    const result = skillsInContext(entries);
    assert.ok(!result.has("git-commit"), "decision entry should not count as in-context");
    assert.ok(!result.has("nix"), "decision entry should not count as in-context");
  });

  it("detects SKILL.md read tool calls in assistant messages", () => {
    const entries = [
      makeToolCallMessage("read", "/Users/me/.pi/agent/skill-profiles/all/docker/SKILL.md"),
    ];
    const result = skillsInContext(entries);
    assert.ok(result.has("docker"));
  });

  it("detects /skill expansions in user messages", () => {
    const entries = [
      makeUserMessage('/skill:python-design loaded\n<skill name="python-design" location="...">...</skill>'),
    ];
    const result = skillsInContext(entries);
    assert.ok(result.has("python-design"));
  });

  it("handles empty and null entries", () => {
    const result = skillsInContext([null, undefined, {}]);
    assert.equal(result.size, 0);
  });

  it("ignores entries with wrong type field", () => {
    // Old test shape (type: "custom" + customType: "skill-router") must not match
    const entries = [
      { type: "custom", customType: CUSTOM_TYPE, data: { injected: ["git-commit"] } },
    ];
    const result = skillsInContext(entries);
    assert.ok(!result.has("git-commit"), "type 'custom' with skill-router customType is a decision shape, not injection");
  });
});

// ── Injection format ────────────────────────────────────────────────

describe("formatSkillMessage", () => {
  it("produces Pi /skill format", () => {
    const entry: CatalogEntry = {
      name: "test-skill",
      description: "A test skill",
      location: "/path/to/test-skill/SKILL.md",
      body: "---\nname: test-skill\n---\n# Test\nContent here.",
    };
    const msg = formatSkillMessage(entry);
    assert.ok(msg.startsWith('<skill name="test-skill"'));
    assert.ok(msg.includes("location=\"/path/to/test-skill/SKILL.md\""));
    assert.ok(msg.includes("References are relative to /path/to/test-skill."));
    assert.ok(msg.includes("Content here."));
    assert.ok(msg.endsWith("</skill>"));
  });
});

// ── Names-only list ─────────────────────────────────────────────────

describe("buildNamesOnlyList", () => {
  it("produces a text block with all catalog names and a real example path", () => {
    const catalog = loadCatalog();
    const block = buildNamesOnlyList(catalog);
    assert.ok(block.includes("Each skill is at"), "has pattern intro");
    assert.ok(block.includes("/SKILL.md, for example"), "has example");
    // Must use a real skill name in the example, not <name>
    assert.ok(!block.includes("/<name>/"), "no literal <name> in path");
    // git-commit should be the example if in catalog
    if (catalog.has("git-commit")) {
      assert.ok(block.includes("/git-commit/SKILL.md"), "uses git-commit as example");
    }
    assert.ok(block.includes("Skills:"));
    for (const [name, e] of catalog) {
      if (e.manual) continue;
      assert.ok(block.includes(name), `missing ${name}`);
    }
  });

  it("does not include descriptions", () => {
    const catalog = loadCatalog();
    const block = buildNamesOnlyList(catalog);
    assert.ok(!block.includes("<description>"), "no XML description tags");
  });
});

// ── System prompt transform ─────────────────────────────────────────

describe("replaceSkillsBlock", () => {
  it("replaces verbose <available_skills> block", () => {
    const verbose = [
      "Base prompt here.",
      "\n\nThe following skills provide specialized instructions for specific tasks.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "When a skill file references a relative path, resolve it against the skill directory.",
      "",
      "<available_skills>",
      '  <skill><name>git-commit</name><description>Commits</description><location>/path</location></skill>',
      "</available_skills>",
    ].join("\n");
    const catalog = loadCatalog();
    const namesBlock = buildNamesOnlyList(catalog);
    const result = replaceSkillsBlock(verbose, namesBlock);
    assert.ok(!result.includes("<available_skills>"), "XML removed");
    assert.ok(result.includes("Each skill is at"), "names-only present");
    assert.ok(result.startsWith("Base prompt here."), "base preserved");
  });

  it("replaces Pi 0.99's sectioned skills block (single newline after <skills>)", () => {
    const sectioned = [
      "Base prompt here.",
      "<skills>",
      "The following skills provide specialized instructions for specific tasks.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "",
      "<available_skills>",
      '  <skill><name>git-commit</name><description>Commits</description><location>/path</location></skill>',
      "</available_skills>",
      "</skills>",
      "<cwd>/repo</cwd>",
    ].join("\n");
    const namesBlock = buildNamesOnlyList(loadCatalog());
    const result = replaceSkillsBlock(sectioned, namesBlock);
    assert.ok(!result.includes("<available_skills>"), "XML removed");
    assert.equal(result.split("The following skills provide").length - 1, 1, "exactly one skills list");
    assert.ok(result.includes("</skills>\n<cwd>/repo</cwd>"), "section structure preserved");
  });

  it("replaces compressed 'Skills under' form", () => {
    const compressed = [
      "Base prompt here.",
      "\n\nThe following skills provide specialized instructions for specific tasks. When a skill name matches the task you are doing, read the SKILL.md.",
      "",
      "Each skill is at /root/<skill>/SKILL.md, for example /root/git-commit/SKILL.md. Skills:",
      "  git-commit, nix, python-design",
    ].join("\n");
    const catalog = loadCatalog();
    const namesBlock = buildNamesOnlyList(catalog);
    const result = replaceSkillsBlock(compressed, namesBlock);
    assert.ok(!result.includes("/root/<skill>/SKILL.md, for example /root/git-commit/SKILL.md. Skills:\n  git-commit, nix"), "old list gone");
    assert.ok(result.includes("Each skill is at"), "new list present");
    assert.ok(result.startsWith("Base prompt here."), "base preserved");
  });

  it("replaces old 'Skills under <root>/<name>/SKILL.md:' form", () => {
    const oldForm = [
      "Base prompt here.",
      "\n\nThe following skills provide specialized instructions for specific tasks. When a skill name matches the task you are doing, read the SKILL.md.",
      "",
      "Skills under /home/user/.pi/agent/skill-profiles/all/<name>/SKILL.md:",
      "  git-commit, nix, python-design",
    ].join("\n");
    const catalog = loadCatalog();
    const namesBlock = buildNamesOnlyList(catalog);
    const result = replaceSkillsBlock(oldForm, namesBlock);
    assert.ok(!result.includes("Skills under"), "old form gone");
    assert.ok(result.includes("Each skill is at"), "new list present");
    assert.ok(result.startsWith("Base prompt here."), "base preserved");
  });

  it("appends when no skill block found", () => {
    const prompt = "Just a plain prompt.";
    const catalog = loadCatalog();
    const namesBlock = buildNamesOnlyList(catalog);
    const result = replaceSkillsBlock(prompt, namesBlock);
    assert.ok(result.startsWith("Just a plain prompt."));
    assert.ok(result.includes("Each skill is at"));
  });
});

// ── Synthetic test vectors ──────────────────────────────────────────

interface TestVector {
  prompt: string;
  expectedHits: Record<string, number>;
  explicit?: boolean;
}

const SYNTHETIC_VECTORS: TestVector[] = [
  // Named-skill matches (score 1.0)
  {
    prompt: "Load the git-commit skill and follow it",
    expectedHits: { "git-commit": 1.0 },
  },
  {
    prompt: "Can you use the nix skill to fix my config?",
    expectedHits: { nix: 1.0 },
  },
  {
    prompt: "Follow the api-design skill for this endpoint",
    expectedHits: { "api-design": 1.0 },
  },
  {
    prompt: "Use the code-reviewer and software-design skills",
    expectedHits: { "code-reviewer": 1.0, "software-design": 1.0 },
  },
  {
    prompt: "Apply git pr conventions here",
    expectedHits: { "git-pr": 1.0 },
  },
  // Enforcer-only matches (score 0.75)
  {
    prompt: "Help me commit my changes and push",
    expectedHits: { "git-commit": 0.75 },
  },
  {
    prompt: "Write a test for the parser module",
    expectedHits: { "test-design": 0.75 },
  },
  {
    prompt: "Refactor this module into smaller functions",
    expectedHits: { "software-design": 0.75 },
  },
  {
    prompt: "Create a Dockerfile for this service",
    expectedHits: { docker: 0.75 },
  },
  {
    prompt: "Fix the nix-darwin configuration",
    expectedHits: { nix: 0.75 },
  },
  {
    prompt: "Review the diff in this PR",
    expectedHits: { "code-reviewer": 0.75 },
  },
  {
    prompt: "Add a pytest fixture for database setup",
    expectedHits: { "python-design": 0.75, "test-design": 0.75 },
  },
  {
    prompt: "Design a REST API for user management",
    expectedHits: { "api-design": 0.75, "software-design": 0.75 },
  },
  {
    prompt: "Create a pull request for the feature branch",
    expectedHits: { "git-pr": 0.75 },
  },
  {
    prompt: "Build a helm chart for the microservice",
    expectedHits: { helm: 1.0 },  // helm is now in catalog; named + enforcer match
  },
  // Named overrides enforcer
  {
    prompt: "Use python-design to write python code",
    expectedHits: { "python-design": 1.0, "software-design": 0.75 },
  },
  // No matches
  {
    prompt: "What is the weather today?",
    expectedHits: {},
  },
  {
    prompt: "Tell me a joke",
    expectedHits: {},
  },
  // Explicit turns — routing is skipped
  {
    prompt: '/skill:git-commit please follow it',
    explicit: true,
    expectedHits: {},
  },
  {
    prompt: '<skill name="nix">content</skill>',
    explicit: true,
    expectedHits: {},
  },
  {
    prompt: "Read the SKILL.md for docker",
    explicit: true,
    expectedHits: {},
  },
  {
    prompt: "brainstorm about API patterns",
    explicit: true,
    expectedHits: {},
  },
  // Named-skill with hyphen-space equivalence
  {
    prompt: "use test design for this",
    expectedHits: { "test-design": 1.0, "software-design": 0.75 },
  },
];

describe("synthetic vectors", () => {
  // Fixed catalog name list so this test does not depend on the live catalog
  const synth = loadCatalog(makeTmpCatalog(SYNTH_SKILLS));
  const names = [...synth.keys()].filter((n) => !synth.get(n)!.manual);
  const nameSet = new Set(names);

  for (const vec of SYNTHETIC_VECTORS) {
    it(`"${vec.prompt.slice(0, 60)}..."`, () => {
      const explicit = isExplicitTurn(vec.prompt.slice(0, 2000), nameSet);

      if (vec.explicit) {
        assert.ok(explicit, "should be detected as explicit");
        return;
      }

      assert.ok(!explicit, "should not be explicit");

      const scores = scorePrompt(vec.prompt, names, undefined, synth);
      // Only check catalog skills in expected hits
      for (const [name, expectedScore] of Object.entries(vec.expectedHits)) {
        if (!nameSet.has(name)) continue;
        assert.equal(
          scores.get(name),
          expectedScore,
          `${name} should score ${expectedScore}, got ${scores.get(name) ?? 0}`,
        );
      }
      // Check no unexpected hits
      for (const [name, score] of scores) {
        if (!(name in vec.expectedHits)) {
          assert.fail(`unexpected hit: ${name} = ${score}`);
        }
      }
    });
  }
});

// ── Dedup across turns (Pi entry shapes) ────────────────────────────

describe("dedup across turns", () => {
  it("skill injected on turn 1 is not re-injected on turn 2", () => {
    const catalog = loadCatalog();
    const names = [...catalog.keys()];

    // Turn 1: git-commit scores and gets injected
    const scores1 = scorePrompt("commit my changes", names, undefined, catalog);
    const inContext1 = new Set<string>();
    const inject1 = selectSkills(scores1, inContext1);
    assert.ok(inject1.some((s) => s.name === "git-commit"), "turn 1 injects git-commit");

    // Turn 2: same prompt, but session now contains the router injection entry
    const entries = [makeRouterInjection(["git-commit"])];
    const inContext2 = skillsInContext(entries);
    assert.ok(inContext2.has("git-commit"), "injection detected in context");
    const scores2 = scorePrompt("commit my changes", names, undefined, catalog);
    const inject2 = selectSkills(scores2, inContext2);
    assert.ok(!inject2.some((s) => s.name === "git-commit"), "turn 2 does not re-inject");
  });

  it("re-injects after compaction removes the injection entry", () => {
    // Simulate: injection at id "inj-1", then compaction with firstKeptEntryId
    // after the injection. buildContextEntries would exclude the injection.
    // We simulate the post-compaction context by only including entries after the cut.
    const postCompactionUser = makeUserMessage("commit my changes");
    // After compaction, only the compaction summary and post-compaction entries remain.
    // The injection entry is gone from context.
    const entries = [postCompactionUser];
    const inContext = skillsInContext(entries);
    assert.ok(!inContext.has("git-commit"), "git-commit not in context after compaction");

    // So it should be re-injected
    const catalog = loadCatalog();
    const names = [...catalog.keys()];
    const scores = scorePrompt("commit my changes", names, undefined, catalog);
    const inject = selectSkills(scores, inContext);
    assert.ok(inject.some((s) => s.name === "git-commit"), "re-injects after compaction");
  });

  it("deduplicates against a SKILL.md read by the model", () => {
    const entries = [
      makeToolCallMessage("read", "/Users/me/.pi/agent/skill-profiles/all/git-commit/SKILL.md"),
    ];
    const inContext = skillsInContext(entries);
    assert.ok(inContext.has("git-commit"), "SKILL.md read detected");

    const catalog = loadCatalog();
    const names = [...catalog.keys()];
    const scores = scorePrompt("commit my changes", names, undefined, catalog);
    const inject = selectSkills(scores, inContext);
    assert.ok(!inject.some((s) => s.name === "git-commit"), "no re-inject after SKILL.md read");
  });

  it("deduplicates against explicit /skill turns", () => {
    const entries = [
      makeUserMessage('/skill:docker loaded\n<skill name="docker" location="...">body</skill>'),
    ];
    const inContext = skillsInContext(entries);
    assert.ok(inContext.has("docker"), "/skill:docker detected in user message");
  });
});

// ── Commit gate (Pi entry shapes) ───────────────────────────────────

describe("commit gate", () => {
  it("injected git-commit satisfies the gate", () => {
    const entries = [makeRouterInjection(["git-commit"])];
    const inContext = skillsInContext(entries);
    assert.ok(inContext.has("git-commit"), "git-commit should be in context");
  });

  it("SKILL.md read satisfies the gate", () => {
    const entries = [
      makeToolCallMessage("read", "/Users/me/.pi/agent/skill-profiles/all/git-commit/SKILL.md"),
    ];
    const inContext = skillsInContext(entries);
    assert.ok(inContext.has("git-commit"));
  });

  it("empty session blocks commit", () => {
    const entries: any[] = [];
    const inContext = skillsInContext(entries);
    assert.ok(!inContext.has("git-commit"), "empty session has no git-commit");
  });

  it("unrelated skills do not satisfy gate", () => {
    const entries = [makeRouterInjection(["nix", "docker"])];
    const inContext = skillsInContext(entries);
    assert.ok(!inContext.has("git-commit"), "unrelated skills don't satisfy gate");
  });
});

// ── Commit gate integration (mock Pi API) ───────────────────────────

describe("commit gate integration", () => {
  it("allows commit when git-commit is in context entries", async () => {
    const handlers: Record<string, Function> = {};
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry() {},
    };
    skillRouter(mockPi as any);

    const toolHandler = handlers["tool_call"];
    assert.ok(toolHandler, "tool_call handler registered");

    const event = { toolName: "bash", input: { command: "git commit -m 'test'" } };
    const ctx = {
      sessionManager: {
        buildContextEntries() {
          return [makeRouterInjection(["git-commit"])];
        },
      },
    };
    const result = await toolHandler(event, ctx);
    assert.equal(result, undefined, "commit should be allowed");
  });

  it("blocks commit when git-commit is absent from context", async () => {
    const handlers: Record<string, Function> = {};
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry() {},
    };
    skillRouter(mockPi as any);

    const toolHandler = handlers["tool_call"];
    const event = { toolName: "bash", input: { command: "git commit -m 'test'" } };
    const ctx = {
      sessionManager: {
        buildContextEntries() {
          return [makeRouterInjection(["nix"])];
        },
      },
    };
    const result = await toolHandler(event, ctx);
    assert.ok(result?.block, "commit should be blocked");
    assert.ok(result.reason.startsWith(GIT_COMMIT_SKILL_MARKER), "reason starts with marker");
    assert.ok(result.reason.includes("Apply the skill instructions below"), `reason: ${result.reason}`);
    assert.ok(result.reason.includes('<skill name="git-commit"'), "reason includes skill body");
  });

  it("blocks commit when session manager throws", async () => {
    const handlers: Record<string, Function> = {};
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry() {},
    };
    skillRouter(mockPi as any);

    const toolHandler = handlers["tool_call"];
    const event = { toolName: "bash", input: { command: "git commit -m 'test'" } };
    const ctx = {
      sessionManager: {
        buildContextEntries() { throw new Error("session unavailable"); },
      },
    };
    const result = await toolHandler(event, ctx);
    assert.ok(result?.block, "commit should be blocked");
    assert.ok(result.reason.includes("Cannot verify"), `reason: ${result.reason}`);
  });

  it("blocks commit when session manager is absent", async () => {
    const handlers: Record<string, Function> = {};
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry() {},
    };
    skillRouter(mockPi as any);

    const toolHandler = handlers["tool_call"];
    const event = { toolName: "bash", input: { command: "git commit -m 'test'" } };
    const ctx = {};
    const result = await toolHandler(event, ctx);
    assert.ok(result?.block, "commit should be blocked");
    assert.ok(result.reason.includes("Apply the skill instructions below"), `reason: ${result.reason}`);
  });
});

// ── getContextEntries ───────────────────────────────────────────────

describe("getContextEntries", () => {
  it("prefers buildContextEntries over getBranch", () => {
    const ctx = {
      sessionManager: {
        buildContextEntries() { return [{ marker: "compaction-aware" }]; },
        getBranch() { return [{ marker: "full-branch" }]; },
      },
    };
    const entries = getContextEntries(ctx);
    assert.equal((entries[0] as any).marker, "compaction-aware");
  });

  it("falls back to getBranch", () => {
    const ctx = {
      sessionManager: {
        getBranch() { return [{ marker: "full-branch" }]; },
      },
    };
    const entries = getContextEntries(ctx);
    assert.equal((entries[0] as any).marker, "full-branch");
  });

  it("returns empty when no session manager", () => {
    const entries = getContextEntries({});
    assert.equal(entries.length, 0);
  });
});

// ── isRealGitCommit (commit gate command introspection) ─────────────

describe("isRealGitCommit", () => {
  // Positive cases: should detect real git commit invocations
  it("detects simple git commit", () => {
    assert.ok(isRealGitCommit("git commit -m x"));
  });

  it("detects git commit after cd &&", () => {
    assert.ok(isRealGitCommit("cd a && git commit -m x"));
  });

  it("detects git -C repo commit", () => {
    assert.ok(isRealGitCommit("git -C repo commit"));
  });

  it("detects git -c user.name=x commit", () => {
    assert.ok(isRealGitCommit("git -c user.name=x commit"));
  });

  it("detects FOO=1 git commit", () => {
    assert.ok(isRealGitCommit("FOO=1 git commit"));
  });

  it("detects multi-line script ending with git commit", () => {
    const cmd = "#!/bin/bash\nset -e\ncd /tmp/repo\ngit add .\ngit commit -F /tmp/msg";
    assert.ok(isRealGitCommit(cmd));
  });

  it("detects git commit after pipe", () => {
    assert.ok(isRealGitCommit("echo y | git commit -m x"));
  });

  it("detects git commit after semicolon", () => {
    assert.ok(isRealGitCommit("echo hello; git commit -m x"));
  });

  it("detects git commit in subshell", () => {
    assert.ok(isRealGitCommit("(git commit -m x)"));
  });

  it("detects git --no-pager commit", () => {
    assert.ok(isRealGitCommit("git --no-pager commit -m x"));
  });

  it("detects git --bare commit", () => {
    assert.ok(isRealGitCommit("git --bare commit -m x"));
  });

  it("detects sudo git commit", () => {
    assert.ok(isRealGitCommit("sudo git commit -m x"));
  });

  // Negative cases: should NOT detect these
  it("passes bd update with git commit in notes", () => {
    assert.ok(!isRealGitCommit("bd update --append-notes='git commit later'"));
  });

  it("passes echo with git commit in double quotes", () => {
    assert.ok(!isRealGitCommit('echo "git commit"'));
  });

  it("passes grep for git commit", () => {
    assert.ok(!isRealGitCommit('grep -n "git commit" f'));
  });

  it("passes heredoc body containing git commit", () => {
    const cmd = "cat > m <<'EOF'\ngit commit -m test\nEOF";
    assert.ok(!isRealGitCommit(cmd));
  });

  it("passes comment containing git commit", () => {
    assert.ok(!isRealGitCommit("# git commit later"));
  });

  it("passes git log --grep commit", () => {
    assert.ok(!isRealGitCommit("git log --grep commit"));
  });

  it("passes git show HEAD:commit.txt", () => {
    assert.ok(!isRealGitCommit("git show HEAD:commit.txt"));
  });

  it("passes echo in single quotes", () => {
    assert.ok(!isRealGitCommit("echo 'git commit -m test'"));
  });

  it("passes bd update with ANSI-C $'...' string containing git commit", () => {
    assert.ok(!isRealGitCommit("bd update --append-notes=$'git commit\nlater'"));
  });
});

// ── Commit gate: marker-based retry and skillsInContext ─────────────

/** toolResult message as persisted by Pi 0.84.2 after a blocked tool call */
function makeToolResultMessage(text: string, parentId?: string): any {
  const id = nextId();
  return {
    type: "message",
    id,
    parentId: parentId ?? nextId(),
    timestamp: new Date().toISOString(),
    message: {
      role: "toolResult",
      toolCallId: `tooluse_${nextId()}`,
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text }],
    },
  };
}

describe("commit gate marker in skillsInContext", () => {
  it("marker-prefixed toolResult counts git-commit as in context", () => {
    const entries = [
      makeToolResultMessage(GIT_COMMIT_SKILL_MARKER + '\n<skill name="git-commit">...</skill>'),
    ];
    const result = skillsInContext(entries);
    assert.ok(result.has("git-commit"), "marker should count");
  });

  it("marker text inside an unrelated read result does not count", () => {
    const entries = [
      makeToolResultMessage("Some file content\n" + GIT_COMMIT_SKILL_MARKER + "\nmore stuff"),
    ];
    const result = skillsInContext(entries);
    assert.ok(!result.has("git-commit"), "embedded marker should not count");
  });

  it("isError: false toolResult with marker does not count", () => {
    // A model could echo the marker in a successful tool result; only error results count.
    const entry = {
      type: "message",
      id: nextId(),
      parentId: nextId(),
      timestamp: new Date().toISOString(),
      message: {
        role: "toolResult",
        toolCallId: `tooluse_${nextId()}`,
        toolName: "bash",
        isError: false,
        content: [{ type: "text", text: GIT_COMMIT_SKILL_MARKER + '\n<skill name="git-commit">...</skill>' }],
      },
    };
    const result = skillsInContext([entry]);
    assert.ok(!result.has("git-commit"), "non-error toolResult with marker should not count");
  });
});

describe("commit gate integration: block-then-retry", () => {
  it("blocks, then the exact block reason in a toolResult makes retry pass", async () => {
    const handlers: Record<string, Function> = {};
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry() {},
    };
    skillRouter(mockPi as any);

    const toolHandler = handlers["tool_call"];
    const event = { toolName: "bash", input: { command: "git commit -m 'test'" } };

    // First attempt: no git-commit in context → blocked
    const ctx1 = {
      sessionManager: {
        buildContextEntries() { return []; },
      },
    };
    const result1 = await toolHandler(event, ctx1);
    assert.ok(result1?.block, "first attempt blocked");
    assert.ok(result1.reason.startsWith(GIT_COMMIT_SKILL_MARKER), "block reason starts with marker");

    // Second attempt: Pi stores the block reason as a toolResult (isError: true).
    // Build that entry from the exact reason the handler returned.
    const blockedEntry = {
      type: "message" as const,
      message: {
        role: "toolResult" as const,
        toolName: "bash",
        isError: true,
        content: [{ type: "text" as const, text: result1.reason }],
      },
    };
    const ctx2 = {
      sessionManager: {
        buildContextEntries() { return [blockedEntry]; },
      },
    };
    const result2 = await toolHandler(event, ctx2);
    assert.equal(result2, undefined, "retry should be allowed");
  });
});

describe("commit gate integration: catalog missing git-commit allows commit", () => {
  it("allows git commit when catalog has no git-commit skill", async () => {
    // Point the config at a temp catalog that lacks git-commit
    const tmpDir = mkdtempSync(pathJoin(tmpdir(), "skill-router-empty-catalog-"));
    const dummyDir = pathJoin(tmpDir, "nix");
    mkdirSync(dummyDir, { recursive: true });
    writeFileSync(pathJoin(dummyDir, "SKILL.md"), "---\nname: nix\ndescription: Nix\n---\n# Nix");

    const saved = _getConfig();
    _setConfig({ ...saved, catalog: tmpDir });

    try {
      const handlers: Record<string, Function> = {};
      const mockPi = {
        on(event: string, handler: Function) { handlers[event] = handler; },
        appendEntry() {},
      };
      skillRouter(mockPi as any);

      const toolHandler = handlers["tool_call"];
      const event = { toolName: "bash", input: { command: "git commit -m x" } };
      const ctx = {
        sessionManager: {
          buildContextEntries() { return []; },
        },
      };
      const result = await toolHandler(event, ctx);
      assert.equal(result, undefined, "commit should be allowed when catalog lacks git-commit");
    } finally {
      _setConfig(saved);
      rmSync(tmpDir, { recursive: true });
    }
  });
});

describe("commit gate integration: does not block non-commit commands", () => {
  it("allows bd update with git commit in notes", async () => {
    const handlers: Record<string, Function> = {};
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry() {},
    };
    skillRouter(mockPi as any);

    const toolHandler = handlers["tool_call"];
    const event = { toolName: "bash", input: { command: "bd update --append-notes='git commit later'" } };
    const ctx = {
      sessionManager: { buildContextEntries() { return []; } },
    };
    const result = await toolHandler(event, ctx);
    assert.equal(result, undefined, "should not be blocked");
  });

  it("allows echo with quoted git commit", async () => {
    const handlers: Record<string, Function> = {};
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry() {},
    };
    skillRouter(mockPi as any);

    const toolHandler = handlers["tool_call"];
    const event = { toolName: "bash", input: { command: 'echo "git commit"' } };
    const ctx = {
      sessionManager: { buildContextEntries() { return []; } },
    };
    const result = await toolHandler(event, ctx);
    assert.equal(result, undefined, "should not be blocked");
  });

  it("allows git log --grep commit", async () => {
    const handlers: Record<string, Function> = {};
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry() {},
    };
    skillRouter(mockPi as any);

    const toolHandler = handlers["tool_call"];
    const event = { toolName: "bash", input: { command: "git log --grep commit" } };
    const ctx = {
      sessionManager: { buildContextEntries() { return []; } },
    };
    const result = await toolHandler(event, ctx);
    assert.equal(result, undefined, "should not be blocked");
  });
});

// ── Kev filter tests (fake model registry) ──────────────────────────

import { rmSync } from "node:fs";
import { join as pathJoin } from "node:path";

const DECIDER_MODEL = { type: "classifier", provider: "decider", id: "default", api: "decider-system-one" };

/**
 * Fake ctx.modelRegistry. `prob(name)` gives each question's bool probability;
 * `classify` replaces the whole classify result (use it for errors and hangs).
 */
function fakeRegistry(
  prob: (name: string) => number = () => 0.9,
  classify?: (model: any, context: any, options: any) => any,
) {
  const calls: Array<{ model: any; context: any; options: any }> = [];
  const lookups: any[][] = [];
  return {
    calls,
    lookups,
    findOfType(type: string, provider: string, id: string) {
      lookups.push([type, provider, id]);
      return type === "classifier" && provider === "decider" && id === "default" ? DECIDER_MODEL : undefined;
    },
    async classify(model: any, context: any, options: any) {
      calls.push({ model, context, options });
      if (classify) return classify(model, context, options);
      const answers: Record<string, any> = {};
      for (const name of Object.keys(context.questions)) answers[name] = { type: "bool", probability: prob(name) };
      return { stopReason: "stop", answers };
    },
  };
}

/** A registry where the decider bridge is not loaded. */
function unregisteredRegistry() {
  return {
    findOfType: () => undefined,
    classify: async () => { throw new Error("classify must not be called"); },
  };
}

function makeCfg(overrides?: Partial<RouterConfig>): RouterConfig {
  return {
    mode: overrides?.mode ?? "inject",
    threshold: overrides?.threshold ?? 0.30,
    timeoutMs: overrides?.timeoutMs ?? 2000,
    catalog: "~/.pi/agent/skill-profiles/all",
    maxSkillsPerTurn: overrides?.maxSkillsPerTurn ?? 2,
  } as RouterConfig;
}

describe("queryKev", () => {
  it("returns probs from the decider answers", async () => {
    const registry = fakeRegistry(() => 0.85);
    const hits = new Map([["git-commit", 0.75], ["nix", 1.0]]);
    const result = await queryKev(hits, loadCatalog(), "commit my nix changes", makeCfg(), registry);
    assert.ok(result.ok);
    assert.equal(result.probs["git-commit"], 0.85);
    assert.equal(result.probs["nix"], 0.85);
  });

  it("looks up decider/default as a classifier and classifies with that model", async () => {
    const registry = fakeRegistry();
    await queryKev(new Map([["git-commit", 0.75]]), loadCatalog(), "commit", makeCfg(), registry);
    assert.deepEqual(registry.lookups, [["classifier", "decider", "default"]]);
    assert.equal(registry.calls.length, 1);
    assert.equal(registry.calls[0].model, DECIDER_MODEL);
  });

  it("sends the state string unchanged", async () => {
    const registry = fakeRegistry();
    await queryKev(new Map([["git-commit", 0.75]]), loadCatalog(), "commit my nix changes", makeCfg(), registry);
    const cwd = process.cwd().replace(process.env.HOME ?? "", "~");
    assert.equal(registry.calls[0].context.state, `Working directory: ${cwd}\nUser request:\ncommit my nix changes`);
  });

  it("truncates the prompt in the state at 2000 chars", async () => {
    const registry = fakeRegistry();
    await queryKev(new Map([["git-commit", 0.75]]), loadCatalog(), "x".repeat(3000), makeCfg(), registry);
    assert.ok(registry.calls[0].context.state.endsWith("\n" + "x".repeat(2000)));
  });

  it("sends each question as type bool with the calibrated instructions and criteria", async () => {
    const cat = loadCatalog(makeTmpCatalog({ alpha: { description: "Does alpha things." } }));
    const registry = fakeRegistry();
    await queryKev(new Map([["alpha", 0.75]]), cat, "state", makeCfg(), registry);
    assert.deepEqual(registry.calls[0].context.questions, {
      alpha: {
        type: "bool",
        instructions: "Would a careful coding agent load the `alpha` skill before handling this request? Skill description: Does alpha things.",
        criteria: {
          true: "The request's task clearly matches this skill's stated purpose",
          false: "The skill is unrelated or only tangential to the request",
        },
      },
    });
  });

  it("passes an abort signal that fires after timeoutMs", async () => {
    const registry = fakeRegistry();
    await queryKev(new Map([["git-commit", 0.75]]), loadCatalog(), "commit", makeCfg({ timeoutMs: 60 }), registry);
    const signal: AbortSignal = registry.calls[0].options.signal;
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(signal.aborted, true);
  });

  it("rejects when decider/default is not registered", async () => {
    const hits = new Map([["git-commit", 0.75]]);
    await assert.rejects(() => queryKev(hits, loadCatalog(), "commit", makeCfg(), unregisteredRegistry()), /not registered/);
    await assert.rejects(() => queryKev(hits, loadCatalog(), "commit", makeCfg(), undefined), /not registered/);
  });

  it("rejects when stopReason is error or aborted", async () => {
    const hits = new Map([["git-commit", 0.75]]);
    const err = fakeRegistry(() => 0.9, () => ({ stopReason: "error", errorMessage: "decider error: HTTP 500", answers: {} }));
    const aborted = fakeRegistry(() => 0.9, () => ({ stopReason: "aborted", answers: {} }));
    await assert.rejects(() => queryKev(hits, loadCatalog(), "commit", makeCfg(), err), /HTTP 500/);
    await assert.rejects(() => queryKev(hits, loadCatalog(), "commit", makeCfg(), aborted), /aborted/);
  });

  it("rejects when classify throws", async () => {
    const registry = fakeRegistry(() => 0.9, () => { throw new Error("boom"); });
    await assert.rejects(() => queryKev(new Map([["git-commit", 0.75]]), loadCatalog(), "commit", makeCfg(), registry), /boom/);
  });

  it("rejects on a missing answer", async () => {
    const registry = fakeRegistry(() => 0.9, () => ({ stopReason: "stop", answers: {} }));
    await assert.rejects(() => queryKev(new Map([["git-commit", 0.75]]), loadCatalog(), "commit", makeCfg(), registry), /invalid probability/);
  });

  it("rejects when the answer has no probability", async () => {
    const registry = fakeRegistry(() => 0.9, () => ({ stopReason: "stop", answers: { "git-commit": { type: "bool" } } }));
    await assert.rejects(() => queryKev(new Map([["git-commit", 0.75]]), loadCatalog(), "commit", makeCfg(), registry), /invalid probability/);
  });

  it("times out when the decider never answers", async () => {
    const registry = fakeRegistry(() => 0.9, () => new Promise(() => {}));
    const start = Date.now();
    await assert.rejects(() => queryKev(new Map([["git-commit", 0.75]]), loadCatalog(), "commit", makeCfg({ timeoutMs: 100 }), registry));
    assert.ok(Date.now() - start < 1000);
  });

  it("returns empty probs and does not call the registry when no hits", async () => {
    const registry = fakeRegistry();
    const result = await queryKev(new Map(), loadCatalog(), "hello", makeCfg(), registry);
    assert.ok(result.ok);
    assert.deepEqual(result.probs, {});
    assert.equal(registry.calls.length, 0);
  });
});

// ── selectSkillsWithKev ─────────────────────────────────────────────

describe("selectSkillsWithKev", () => {
  it("keeps high-p and drops low-p hits", () => {
    const hitNames = new Set(["git-commit", "nix"]);
    const kevProbs = { "git-commit": 0.9, "nix": 0.1 };
    const result = selectSkillsWithKev(hitNames, kevProbs, new Set(), 0.3, 2);
    assert.equal(result.length, 1);
    assert.equal(result[0].name, "git-commit");
  });

  it("orders by score (1+p) desc then name desc", () => {
    const hitNames = new Set(["alpha", "beta", "gamma"]);
    const kevProbs = { alpha: 0.5, beta: 0.8, gamma: 0.8 };
    const result = selectSkillsWithKev(hitNames, kevProbs, new Set(), 0.3, 3);
    assert.deepEqual(result.map(s => s.name), ["gamma", "beta", "alpha"]);
  });

  it("caps at maxSkillsPerTurn", () => {
    const hitNames = new Set(["a", "b", "c"]);
    const kevProbs = { a: 0.9, b: 0.8, c: 0.7 };
    const result = selectSkillsWithKev(hitNames, kevProbs, new Set(), 0.3, 2);
    assert.equal(result.length, 2);
  });

  it("deduplicates against inContext", () => {
    const hitNames = new Set(["git-commit"]);
    const kevProbs = { "git-commit": 0.9 };
    const result = selectSkillsWithKev(hitNames, kevProbs, new Set(["git-commit"]), 0.3, 2);
    assert.equal(result.length, 0);
  });
});


// ── Integration: modes (inject / shadow / off) with Kev server ──────

describe("integration: inject mode with Kev", () => {
  it("inject mode keeps high-p, drops low-p, injects remaining", async () => {
    const registry = fakeRegistry((name) => name === "git-commit" ? 0.9 : 0.1);

    const handlers: Record<string, Function> = {};
    const appendedEntries: any[] = [];
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
    };
    skillRouter(mockPi as any);

    const saved = _getConfig();
    _setConfig(makeCfg());

    try {
      const event = { prompt: "commit my changes and refactor the module", systemPrompt: "Base prompt" };
      const ctx = { sessionManager: { buildContextEntries() { return []; } }, modelRegistry: registry };
      const result = await handlers["before_agent_start"](event, ctx);
      const decision = appendedEntries.find(e => e.type === DECISION_ENTRY);
      assert.ok(decision, "decision entry recorded");
      assert.equal(decision.data.kev, "ok");
      assert.ok(decision.data.injected.includes("git-commit"));
      assert.ok(!decision.data.injected.includes("software-design"));
    } finally {
      _setConfig(saved);
    }
  });
});

describe("integration: shadow mode", () => {
  it("logs decision with wouldInject but returns nothing", async () => {
    const registry = fakeRegistry(() => 0.9);

    const handlers: Record<string, Function> = {};
    const appendedEntries: any[] = [];
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
    };
    skillRouter(mockPi as any);

    const saved = _getConfig();
    _setConfig(makeCfg({ mode: "shadow" }));

    try {
      const event = { prompt: "commit my changes", systemPrompt: "Base" };
      const ctx = { sessionManager: { buildContextEntries() { return []; } }, modelRegistry: registry };
      const result = await handlers["before_agent_start"](event, ctx);
      assert.equal(result, undefined, "shadow mode returns nothing");
      const decision = appendedEntries.find(e => e.type === DECISION_ENTRY);
      assert.ok(decision, "decision logged");
      assert.equal(decision.data.mode, "shadow");
      assert.ok(decision.data.wouldInject.length > 0, "wouldInject populated");
      assert.equal(decision.data.kev, "ok");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("integration: off mode", () => {
  it("returns nothing from before_agent_start", async () => {
    const handlers: Record<string, Function> = {};
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry() {},
    };
    skillRouter(mockPi as any);

    const saved = _getConfig();
    _setConfig({ ...saved, mode: "off" });
    try {
      const event = { prompt: "commit my changes", systemPrompt: "Base" };
      const ctx = { sessionManager: { buildContextEntries() { return []; } } };
      const result = await handlers["before_agent_start"](event, ctx);
      assert.equal(result, undefined, "off mode returns nothing");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("integration: Kev failure fallback", () => {
  it("timeout falls back to rules-only", async () => {
    // A decider that never answers and ignores the abort signal
    const registry = fakeRegistry(() => 0.9, () => new Promise(() => {}));

    const handlers: Record<string, Function> = {};
    const appendedEntries: any[] = [];
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
    };
    skillRouter(mockPi as any);

    const saved = _getConfig();
    _setConfig(makeCfg({ timeoutMs: 100 }));

    try {
      const event = { prompt: "commit my changes", systemPrompt: "Base" };
      const ctx = { sessionManager: { buildContextEntries() { return []; } }, modelRegistry: registry };
      const result = await handlers["before_agent_start"](event, ctx);
      const decision = appendedEntries.find(e => e.type === DECISION_ENTRY);
      assert.ok(decision, "decision recorded");
      assert.equal(decision.data.kev, "failed");
      // Should still inject via rules-only
      assert.ok(decision.data.injected.includes("git-commit"), "rules-only fallback injects git-commit");
    } finally {
      _setConfig(saved);
    }
  });

  it("decider error result falls back to rules-only", async () => {
    const registry = fakeRegistry(() => 0.9, () => ({ stopReason: "error", errorMessage: "decider error: HTTP 500", answers: {} }));

    const handlers: Record<string, Function> = {};
    const appendedEntries: any[] = [];
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
    };
    skillRouter(mockPi as any);

    const saved = _getConfig();
    _setConfig(makeCfg());

    try {
      const event = { prompt: "commit my changes", systemPrompt: "Base" };
      const ctx = { sessionManager: { buildContextEntries() { return []; } }, modelRegistry: registry };
      await handlers["before_agent_start"](event, ctx);
      const decision = appendedEntries.find(e => e.type === DECISION_ENTRY);
      assert.equal(decision.data.kev, "failed");
      assert.ok(decision.data.injected.includes("git-commit"));
    } finally {
      _setConfig(saved);
    }
  });

  it("missing answers fall back to rules-only", async () => {
    const registry = fakeRegistry(() => 0.9, () => ({ stopReason: "stop", answers: {} }));

    const handlers: Record<string, Function> = {};
    const appendedEntries: any[] = [];
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
    };
    skillRouter(mockPi as any);

    const saved = _getConfig();
    _setConfig(makeCfg());

    try {
      const event = { prompt: "commit my changes", systemPrompt: "Base" };
      const ctx = { sessionManager: { buildContextEntries() { return []; } }, modelRegistry: registry };
      await handlers["before_agent_start"](event, ctx);
      const decision = appendedEntries.find(e => e.type === DECISION_ENTRY);
      assert.equal(decision.data.kev, "failed");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("integration: decider/default not registered", () => {
  it("falls back to rules-only in before_agent_start", async () => {
    const handlers: Record<string, Function> = {};
    const appendedEntries: any[] = [];
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
    };
    skillRouter(mockPi as any);

    const saved = _getConfig();
    _setConfig(makeCfg());
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const event = { prompt: "commit my changes", systemPrompt: "Base" };
      const ctx = { sessionManager: { buildContextEntries() { return []; } }, modelRegistry: unregisteredRegistry() };
      await handlers["before_agent_start"](event, ctx);
      const decision = appendedEntries.find(e => e.type === DECISION_ENTRY);
      assert.equal(decision.data.kev, "failed");
      assert.ok(decision.data.injected.includes("git-commit"));
    } finally {
      console.warn = origWarn;
      _setConfig(saved);
    }
  });
});

describe("integration: no Kev request when no rule hits", () => {
  it("does not call Kev when prompt has no matches", async () => {
    const registry = fakeRegistry();

    const handlers: Record<string, Function> = {};
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry() {},
    };
    skillRouter(mockPi as any);

    const saved = _getConfig();
    _setConfig(makeCfg());

    try {
      const event = { prompt: "what is the weather today?", systemPrompt: "Base" };
      const ctx = { sessionManager: { buildContextEntries() { return []; } }, modelRegistry: registry };
      await handlers["before_agent_start"](event, ctx);
      assert.equal(registry.calls.length, 0, "no request to Kev when no rule hits");
    } finally {
      _setConfig(saved);
    }
  });
});

// ── Invalid probability guard ───────────────────────────────────────

describe("queryKev invalid probability guard", () => {
  for (const [label, p] of [["NaN", NaN], ["> 1", 1.5], ["< 0", -0.5], ["a string", "0.9"], ["null", null]] as const) {
    it(`rejects probability ${label}`, async () => {
      const registry = fakeRegistry(() => p as any);
      await assert.rejects(
        () => queryKev(new Map([["git-commit", 0.75]]), loadCatalog(), "commit", makeCfg(), registry),
        /invalid probability/,
      );
    });
  }
});

describe("kevThenRules decider fallback", () => {
  const warnings = async (fn: () => Promise<void>): Promise<string[]> => {
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...a: any[]) => { warns.push(a.join(" ")); };
    try { await fn(); } finally { console.warn = orig; }
    return warns;
  };

  it("falls back to rules and warns at most once when decider/default is not registered", async () => {
    const hits = new Map([["git-commit", 0.75]]);
    const registry = unregisteredRegistry();
    const results: any[] = [];
    const warns = await warnings(async () => {
      for (let i = 0; i < 3; i++) results.push(await kevThenRules(hits, loadCatalog(), "state", new Set(), makeCfg(), registry));
    });
    for (const r of results) {
      assert.equal(r.kevStatus, "failed");
      assert.ok(r.toInject.some((s: any) => s.name === "git-commit"));
    }
    assert.ok(warns.length <= 1, `warned ${warns.length} times`);
  });

  it("with no decider/default model, runs the rules at once without waiting for timeoutMs", async () => {
    const hits = new Map([["git-commit", 0.75]]);
    let classifyCalls = 0;
    const registry = {
      ...unregisteredRegistry(),
      classify: async () => { classifyCalls++; return new Promise<any>(() => {}); },
    };
    const start = Date.now();
    let r: any;
    await warnings(async () => { r = await kevThenRules(hits, loadCatalog(), "state", new Set(), makeCfg({ timeoutMs: 60_000 }), registry); });
    assert.equal(r.kevStatus, "failed");
    assert.ok(r.toInject.some((s: any) => s.name === "git-commit"));
    assert.equal(classifyCalls, 0, "no classify call");
    assert.ok(Date.now() - start < 1000, "did not wait for timeoutMs");
  });

  it("falls back to rules within timeoutMs when the decider is unreachable", async () => {
    const hits = new Map([["git-commit", 0.75]]);
    const registry = fakeRegistry(() => 0.9, () => new Promise(() => {}));
    const start = Date.now();
    let r: any;
    await warnings(async () => { r = await kevThenRules(hits, loadCatalog(), "state", new Set(), makeCfg({ timeoutMs: 100 }), registry); });
    assert.equal(r.kevStatus, "failed");
    assert.ok(r.toInject.some((s: any) => s.name === "git-commit"));
    assert.ok(Date.now() - start < 1000);
  });

  it("selects with decider probabilities and threshold", async () => {
    const hits = new Map([["git-commit", 0.75], ["nix", 1.0]]);
    const registry = fakeRegistry((name) => (name === "git-commit" ? 0.31 : 0.29));
    const r = await kevThenRules(hits, loadCatalog(), "state", new Set(), makeCfg({ threshold: 0.30 }), registry);
    assert.equal(r.kevStatus, "ok");
    assert.deepEqual(r.toInject.map((s) => s.name), ["git-commit"]);
  });
});

// ── selectSkillsWithKev takes Set ───────────────────────────────────

describe("selectSkillsWithKev (Set interface)", () => {
  it("accepts a Set of hit names", () => {
    const hitNames = new Set(["git-commit", "nix"]);
    const kevProbs = { "git-commit": 0.9, "nix": 0.1 };
    const result = selectSkillsWithKev(hitNames, kevProbs, new Set(), 0.3, 2);
    assert.equal(result.length, 1);
    assert.equal(result[0].name, "git-commit");
  });
});

// ── Config parsing ──────────────────────────────────────────────────

describe("config parsing", () => {
  it("loadConfig returns a valid config object", () => {
    const cfg = loadConfig();
    assert.ok(["inject", "shadow", "off"].includes(cfg.mode));
    assert.ok(typeof cfg.timeoutMs === "number");
    assert.ok(typeof cfg.threshold === "number");
    assert.ok(typeof cfg.maxSkillsPerTurn === "number");
    assert.ok(typeof cfg.catalog === "string");
    assert.ok(!("decider" in cfg));
  });

  it("loadConfig reads top-level threshold and timeoutMs, drops invalid values, ignores a decider block", () => {
    const savedHome = process.env.HOME;
    const home = mkdtempSync(join(tmpdir(), "sr-home-"));
    mkdirSync(join(home, ".pi/agent"), { recursive: true });
    const load = (raw: any) => {
      writeFileSync(join(home, ".pi/agent/skill-router.json"), JSON.stringify(raw));
      return loadConfig();
    };
    const origWarn = console.warn;
    console.warn = () => {};
    process.env.HOME = home;
    try {
      const set = load({ threshold: 0.4, timeoutMs: 900 });
      const unset = load({});
      const invalid = load({ threshold: 2, timeoutMs: -1 });
      const legacy = load({
        threshold: 0.5,
        decider: { url: "https://gw.example", path: "/x", model: "m", apiKeyCommand: "c", apiKeyEnv: "E", timeoutMs: 5, threshold: 0.9 },
      });

      assert.deepEqual([set.threshold, set.timeoutMs], [0.4, 900]);
      assert.deepEqual([unset.threshold, unset.timeoutMs], [0.30, 1500]);
      assert.deepEqual([invalid.threshold, invalid.timeoutMs], [0.30, 1500]);
      assert.deepEqual([legacy.threshold, legacy.timeoutMs], [0.5, 1500]);
      assert.ok(!("decider" in legacy));
    } finally {
      console.warn = origWarn;
      process.env.HOME = savedHome;
    }
  });

  it("expandTilde replaces leading ~", () => {
    const home = process.env.HOME ?? "";
    assert.equal(expandTilde("~/foo/bar"), `${home}/foo/bar`);
    assert.equal(expandTilde("/absolute/path"), "/absolute/path");
    assert.equal(expandTilde("relative/path"), "relative/path");
  });
});

/** Route each task object as its own subagent call input (skills land on task.skill). */
async function routeEach(tasks: any[], ...rest: any[]): Promise<void> {
  for (const t of tasks) await (routeSubagentSkills as any)(t, ...rest);
}

// ── Subagent routing tests ──────────────────────────────────────────

describe("subagent routing: Python design task gets python-design", () => {
  it("injects python-design (and software-design) into the skill field", async () => {
    const registry = fakeRegistry(() => 0.9);

    const saved = _getConfig();
    _setConfig(makeCfg());
    const appendedEntries: any[] = [];
    const mockPi = {
      on() {},
      appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
    };

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [
        { task: "Implement a Python FastAPI endpoint for user registration with pydantic models" },
      ];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, mockPi as any, { modelRegistry: registry });

      assert.ok(Array.isArray((tasks[0] as any).skill), "skill should be set");
      assert.ok((tasks[0] as any).skill.includes("python-design"), "should have python-design");
      // software-design matches via enforcer "implement"
      // With max 2 skills, both should be injected
      const decision = appendedEntries.find(e => e.type === DECISION_ENTRY);
      assert.ok(decision, "decision entry logged");
      assert.ok(decision.data.subagent, "subagent marker set");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: existing skill values preserved", () => {
  it("merges picks after existing skill names (CSV string input)", async () => {
    const registry = fakeRegistry(() => 0.9);

    const saved = _getConfig();
    _setConfig(makeCfg());

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [
        { task: "Write python tests for the parser", skill: "my-skill, other" },
      ];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, { on() {}, appendEntry() {} } as any, { modelRegistry: registry });

      assert.deepEqual((tasks[0] as any).skill.slice(0, 2), ["my-skill", "other"], "original preserved");
      assert.ok((tasks[0] as any).skill.length > 2, "picks appended");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: no-hit task unchanged", () => {
  it("task with no matches stays untouched", async () => {
    const saved = _getConfig();
    _setConfig({ ...saved, mode: "inject" });

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [
        { task: "What is the weather today?" },
      ];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, { on() {}, appendEntry() {} } as any, {});

      assert.equal((tasks[0] as any).skill, undefined, "no skill set");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: multiple tasks routed independently", () => {
  it("each task scored and injected independently", async () => {
    const registry = fakeRegistry(() => 0.9);

    const saved = _getConfig();
    _setConfig(makeCfg());

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [
        { task: "Implement a Python service" },
        { task: "What is the weather today?" },
        { task: "Write a unit test for the parser module" },
      ];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, { on() {}, appendEntry() {} } as any, { modelRegistry: registry });

      // Task 0: python-design/software-design
      assert.ok((tasks[0] as any).skill?.length > 0, "task 0 injected");
      // Task 1: no hits
      assert.equal((tasks[1] as any).skill, undefined, "task 1 unchanged");
      // Task 2: test-design
      assert.ok((tasks[2] as any).skill?.includes("test-design"), "task 2 injected test-design");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: idempotence", () => {
  it("running twice does not double-inject", async () => {
    const registry = fakeRegistry(() => 0.9);

    const saved = _getConfig();
    _setConfig(makeCfg());

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [
        { task: "Write python code with pytest" },
      ];

      const mockPi = { on() {}, appendEntry() {} } as any;
      await routeEach(tasks, catalog, catalogNames, catalogNameSet, mockPi, { modelRegistry: registry });
      const afterFirst = JSON.stringify((tasks[0] as any).skill);
      assert.ok(afterFirst, "first pass injected");

      // Second pass: skills already in the skill field should be skipped
      await routeEach(tasks, catalog, catalogNames, catalogNameSet, mockPi, { modelRegistry: registry });
      const afterSecond = JSON.stringify((tasks[0] as any).skill);
      assert.equal(afterFirst, afterSecond, "second pass is no-op (idempotent)");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: shadow mode logs without mutating", () => {
  it("logs wouldInject but does not set skill", async () => {
    const registry = fakeRegistry(() => 0.9);

    const saved = _getConfig();
    _setConfig(makeCfg({ mode: "shadow" }));
    const appendedEntries: any[] = [];
    const mockPi = {
      on() {},
      appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
    };

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [
        { task: "Implement a Python FastAPI service" },
      ];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, mockPi as any, { modelRegistry: registry });

      assert.equal((tasks[0] as any).skill, undefined, "shadow mode does not mutate");
      const decision = appendedEntries.find(e => e.type === DECISION_ENTRY);
      assert.ok(decision, "decision logged");
      assert.ok(decision.data.subagent, "subagent marker");
      assert.equal(decision.data.mode, "shadow");
      assert.ok(decision.data.wouldInject.length > 0, "wouldInject populated");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: shadow mode with two tasks", () => {
  it("logs the same would-inject picks for both tasks", async () => {
    const registry = fakeRegistry(() => 0.9);

    const saved = _getConfig();
    _setConfig(makeCfg({ mode: "shadow" }));
    const appendedEntries: any[] = [];
    const mockPi = {
      on() {},
      appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
    };

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const input: any = {
        tasks: [
          { task: "Implement a Python FastAPI service" },
          { task: "Implement a Python FastAPI service" },
        ],
      };

      await (routeSubagentSkills as any)(input, catalog, catalogNames, catalogNameSet, mockPi as any, { modelRegistry: registry });

      assert.equal(input.skill, undefined, "shadow mode does not mutate");
      const decisions = appendedEntries.filter(e => e.type === DECISION_ENTRY);
      assert.equal(decisions.length, 2);
      assert.ok(decisions[0].data.wouldInject.length > 0);
      assert.deepEqual(decisions[1].data.wouldInject, decisions[0].data.wouldInject);
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: off mode does nothing", () => {
  it("tool_call handler skips subagent when mode is off", async () => {
    const handlers: Record<string, Function> = {};
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry() {},
    };
    skillRouter(mockPi as any);

    const saved = _getConfig();
    _setConfig({ ...saved, mode: "off" });

    try {
      const tasks = [{ task: "Write python tests" }];
      const event = { toolName: "subagent", input: { tasks } };
      const ctx = {};
      await handlers["tool_call"](event, ctx);
      assert.equal((tasks[0] as any).skill, undefined, "off mode leaves tasks untouched");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: Kev failure falls back to rules-only", () => {
  it("injects via rules when Kev returns 500", async () => {
    const registry = fakeRegistry(() => 0.9, () => ({ stopReason: "error", errorMessage: "decider error: HTTP 500", answers: {} }));

    const saved = _getConfig();
    _setConfig(makeCfg());
    const appendedEntries: any[] = [];

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [
        { task: "Help me commit my changes" },
      ];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, {
        on() {},
        appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
      } as any, { modelRegistry: registry });

      assert.ok((tasks[0] as any).skill?.includes("git-commit"), "rules-only fallback injects git-commit");
      const decision = appendedEntries.find(e => e.type === DECISION_ENTRY);
      assert.equal(decision.data.kev, "failed");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: Kev low p drops a skill", () => {
  it("drops skill when Kev returns low probability", async () => {
    const registry = fakeRegistry((name) => name === "software-design" ? 0.9 : 0.05);

    const saved = _getConfig();
    _setConfig(makeCfg());

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [
        { task: "Implement a Python service with FastAPI" },
      ];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, { on() {}, appendEntry() {} } as any, { modelRegistry: registry });

      const sp = (tasks[0] as any).skill?.join(",") ?? "";
      assert.ok(sp.includes("software-design"), "high-p skill injected");
      assert.ok(!sp.includes("python-design"), "low-p skill dropped");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: throwing path leaves input untouched", () => {
  it("exception in routeSubagentSkills does not break subagent", async () => {
    const handlers: Record<string, Function> = {};
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry() {},
    };
    skillRouter(mockPi as any);

    const saved = _getConfig();
    // Set up a config with an invalid/unreachable URL to provoke errors
    _setConfig({
      ...saved,
      mode: "inject",
      timeoutMs: 50,
    });

    try {
      // tasks with non-string .task should be skipped gracefully
      const tasks = [
        { task: 123 },  // non-string
        { task: "Write python code" },  // valid but Kev will fail -> rules fallback
        { notATask: true },  // no .task
      ];
      const event = { toolName: "subagent", input: { tasks } };
      const ctx = {};
      // Should not throw
      await handlers["tool_call"](event, ctx);
      const input: any = event.input;
      assert.equal(input.tasks[0].skill, undefined, "per-task skill never set");
      assert.ok(input.skill?.length > 0, "valid task still names skills via fallback");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: commit gate still works alongside subagent", () => {
  it("blocks git commit even after subagent routing runs", async () => {
    const handlers: Record<string, Function> = {};
    const mockPi = {
      on(event: string, handler: Function) { handlers[event] = handler; },
      appendEntry() {},
    };
    skillRouter(mockPi as any);

    const saved = _getConfig();
    _setConfig({ ...saved, mode: "inject" });

    try {
      // Commit gate test
      const event = { toolName: "bash", input: { command: "git commit -m 'test'" } };
      const ctx = {
        sessionManager: {
          buildContextEntries() { return []; },
        },
      };
      const result = await handlers["tool_call"](event, ctx);
      assert.ok(result?.block, "commit should be blocked");
      assert.ok(result.reason.includes("Apply the skill instructions below"), `reason: ${result.reason}`);
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: Kev state format", () => {
  it("sends correct state string with cwd and task text", async () => {
    const registry = fakeRegistry(() => 0.9);

    const saved = _getConfig();
    _setConfig(makeCfg());

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [
        { task: "Write python code" },
      ];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, { on() {}, appendEntry() {} } as any, { cwd: "/Users/me/myproject", modelRegistry: registry });

      const capturedState: string = registry.calls[0].context.state;
      assert.equal(capturedState, "Working directory: /Users/me/myproject\nUser request:\nWrite python code");
      assert.ok(capturedState.includes("Working directory:"), "state has cwd");
      assert.ok(capturedState.includes("User request:"), "state has user request");
      assert.ok(capturedState.includes("Write python code"), "state has task text");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: concurrent Kev queries bounded by ~1x timeoutMs", () => {
  it("4 tasks with slow server complete in under 2x timeoutMs total", async () => {
    const TIMEOUT_MS = 200;
    // A decider that never answers and ignores the abort signal
    const registry = fakeRegistry(() => 0.9, () => new Promise(() => {}));

    const saved = _getConfig();
    _setConfig(makeCfg({ timeoutMs: TIMEOUT_MS }));

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [
        { task: "Help me commit my changes" },
        { task: "Write python tests for the parser" },
        { task: "Create a Dockerfile for this service" },
        { task: "Refactor this module into smaller functions" },
      ];

      const start = Date.now();
      const input: any = { tasks };
      await routeSubagentSkills(input, catalog, catalogNames, catalogNameSet, { on() {}, appendEntry() {} } as any, { modelRegistry: registry });
      const elapsed = Date.now() - start;

      // If sequential, would be ~4 x TIMEOUT_MS = 800ms.
      // Concurrent: should be ~1 x TIMEOUT_MS. Allow 2x for CI jitter.
      assert.ok(
        elapsed < 2 * TIMEOUT_MS,
        `Expected < ${2 * TIMEOUT_MS}ms, got ${elapsed}ms (sequential would be ~${4 * TIMEOUT_MS}ms)`,
      );

      // Rules-only fallback still names skills
      assert.ok(input.skill?.length > 0, "rules-only fallback names skills");
    } finally {
      _setConfig(saved);
    }
  });
});

// ── Coding task detection ───────────────────────────────────────────

describe("isCodingTask", () => {
  it("detects write tool", () => {
    assert.ok(isCodingTask({ task: "x", tools: ["read", "write", "bash"] }));
  });

  it("detects edit tool", () => {
    assert.ok(isCodingTask({ task: "x", tools: ["edit"] }));
  });

  it("detects tool objects with name", () => {
    assert.ok(isCodingTask({ task: "x", tools: [{ name: "write" }] }));
  });

  it("detects worktree flag", () => {
    assert.ok(isCodingTask({ task: "x", worktree: true }));
  });

  it("detects allowTreeMutation flag", () => {
    assert.ok(isCodingTask({ task: "x", allowTreeMutation: true }));
  });

  it("read-only task is not coding", () => {
    assert.ok(!isCodingTask({ task: "x", tools: ["read", "grep", "bash"] }));
  });

  it("no tools is not coding", () => {
    assert.ok(!isCodingTask({ task: "x" }));
  });
});

// ── Language detection ──────────────────────────────────────────────

describe("detectLanguages (route-paths)", () => {
  const catDir = makeTmpCatalog({
    "python-design": { routePaths: "**/*.py pyproject.toml" },
    nix: { routePaths: "**/*.nix flake.nix" },
    docker: { routePaths: "Dockerfile" },
    love2d: { routePaths: "conf.lua" },
    hidden: { routePaths: "**/*.py", manual: true },
  });
  const idx = buildRouteIndex(loadCatalog(catDir));
  const topDir = (files: string[]) => {
    const d = mkdtempSync(pathJoin(tmpdir(), "skill-router-test-"));
    for (const f of files) writeFileSync(pathJoin(d, f), "x");
    return d;
  };

  it("detects path token in text", () => {
    assert.deepEqual(detectLanguages("Edit the file src/app.py, then stop", "/tmp/nonexistent", idx), ["python-design"]);
  });

  it("detects extensionless names and quoted tokens", () => {
    assert.deepEqual(detectLanguages("Fix `Dockerfile`.", "/tmp/nonexistent", idx), ["docker"]);
  });

  it("detects top-level files of repo root", () => {
    const d = topDir(["flake.nix"]);
    try { assert.deepEqual(detectLanguages("Fix it", d, idx), ["nix"]); } finally { rmSync(d, { recursive: true }); }
    const p = topDir(["pyproject.toml"]);
    try { assert.deepEqual(detectLanguages("Fix it", p, idx), ["python-design"]); } finally { rmSync(p, { recursive: true }); }
  });

  it("main.lua alone adds no love2d; manual skills never detected", () => {
    assert.deepEqual(detectLanguages("Edit main.lua", "/tmp/nonexistent", idx), []);
    assert.ok(!detectLanguages("Edit a.py", "/tmp/nonexistent", idx).includes("hidden"));
  });

  it("detects multiple", () => {
    const langs = detectLanguages("Edit app.py and Dockerfile", "/tmp/nonexistent", idx);
    assert.ok(langs.includes("python-design") && langs.includes("docker"));
  });

  it("installed catalog route-paths cover the former language signals", () => {
    const catalog = loadCatalog();
    const installed = buildRouteIndex(catalog);
    const signals: Record<string, string[]> = {
      "python-design": ["a.py", "pyproject.toml", "setup.py", "requirements.txt"],
      nix: ["a.nix", "flake.nix"],
      docker: ["Dockerfile", "docker-compose.yml", "compose.yaml"],
      helm: ["Chart.yaml"],
      "odin-design": ["a.odin"],
      godot: ["a.gd", "a.tscn", "project.godot"],
      "godot-shader": ["a.gdshader"],
      "love2d-fennel": ["a.fnl"],
      love2d: ["conf.lua"],
    };
    for (const required of ["python-design", "nix", "docker", "helm"]) {
      assert.ok(catalog.has(required), `${required} missing from installed catalog`);
    }
    for (const [skill, files] of Object.entries(signals)) {
      if (!catalog.has(skill)) continue;
      for (const f of files) {
        assert.ok([...installed.values()].some((r) => r.paths && matchPath(r.paths, f)), `no skill route-paths match ${f}`);
      }
    }
  });
});

// ── resolveRepoRoot ─────────────────────────────────────────────────

describe("resolveRepoRoot", () => {
  it("extracts Repo root from task text", () => {
    const tmpDir = mkdtempSync(pathJoin(tmpdir(), "skill-router-test-"));
    try {
      const text = `### Worktree\nRepo root: ${tmpDir}\n\nDo stuff`;
      assert.equal(resolveRepoRoot(text, "/fallback"), tmpDir);
    } finally {
      rmSync(tmpDir, { recursive: true });
    }
  });

  it("falls back when Repo root path doesn't exist", () => {
    const text = "Repo root: /nonexistent/path\nDo stuff";
    assert.equal(resolveRepoRoot(text, "/fallback"), "/fallback");
  });

  it("falls back when Repo root path is a regular file", () => {
    const tmpFile = pathJoin(mkdtempSync(pathJoin(tmpdir(), "skill-router-test-")), "afile.txt");
    writeFileSync(tmpFile, "not a directory");
    const text = `Repo root: ${tmpFile}\nDo stuff`;
    assert.equal(resolveRepoRoot(text, "/fallback"), "/fallback");
    rmSync(tmpFile);
  });

  it("falls back when no Repo root in text", () => {
    assert.equal(resolveRepoRoot("Just do stuff", "/fallback"), "/fallback");
  });
});

// ── Coding task subagent integration ────────────────────────────────

describe("subagent routing: coding task with pyproject.toml gets python-design + software-design", () => {
  it("injects python-design and software-design even when text never mentions Python", async () => {
    const tmpDir = mkdtempSync(pathJoin(tmpdir(), "skill-router-test-"));
    writeFileSync(pathJoin(tmpDir, "pyproject.toml"), "[tool.pytest]");

    const saved = _getConfig();
    // Use unreachable Kev so we get rules-only fallback; language skills bypass Kev anyway
    _setConfig({
      ...saved,
      mode: "inject",
      maxSkillsPerTask: 3,
      timeoutMs: 50,
    });
    const appendedEntries: any[] = [];
    const mockPi = {
      on() {},
      appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
    };

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [{
        task: `Repo root: ${tmpDir}\n\nFix the parsing bug in the tokenizer module`,
        tools: ["read", "edit", "bash"],
        worktree: true,
      }];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, mockPi as any, { cwd: tmpDir });

      const sp = (tasks[0] as any).skill?.join(",") ?? "";
      assert.ok(sp.includes("python-design"), "should have python-design");
      assert.ok(sp.includes("software-design"), "should have software-design");

      const decision = appendedEntries.find(e => e.type === DECISION_ENTRY);
      assert.ok(decision, "decision entry logged");
      assert.equal(decision.data.coding, true);
      assert.ok(decision.data.languages.includes("python-design"));
    } finally {
      _setConfig(saved);
      rmSync(tmpDir, { recursive: true });
    }
  });
});

describe("subagent routing: text with foo.nix gets nix skill", () => {
  it("detects nix from file extension in task text", async () => {
    const saved = _getConfig();
    _setConfig({
      ...saved,
      mode: "inject",
      maxSkillsPerTask: 3,
      timeoutMs: 50,
    });

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [{
        task: "Edit foo.nix to add the new package",
        tools: ["write", "bash"],
      }];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, { on() {}, appendEntry() {} } as any, {});

      const sp = (tasks[0] as any).skill?.join(",") ?? "";
      assert.ok(sp.includes("nix"), "should have nix");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: Repo root from task text", () => {
  it("uses Repo root path for marker file detection", async () => {
    const tmpDir = mkdtempSync(pathJoin(tmpdir(), "skill-router-test-"));
    writeFileSync(pathJoin(tmpDir, "flake.nix"), "{}");

    const saved = _getConfig();
    _setConfig({
      ...saved,
      mode: "inject",
      maxSkillsPerTask: 3,
      timeoutMs: 50,
    });

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [{
        task: `Repo root: ${tmpDir}\n\nFix the build configuration`,
        tools: ["edit"],
      }];

      // cwd is something else entirely
      await routeEach(tasks, catalog, catalogNames, catalogNameSet, { on() {}, appendEntry() {} } as any, { cwd: "/tmp/elsewhere" });

      const sp = (tasks[0] as any).skill?.join(",") ?? "";
      assert.ok(sp.includes("nix"), "should detect nix from flake.nix in Repo root");
    } finally {
      _setConfig(saved);
      rmSync(tmpDir, { recursive: true });
    }
  });
});

describe("subagent routing: read-only task unchanged from today", () => {
  it("task with read/grep tools is not a coding task", async () => {
    const tmpDir = mkdtempSync(pathJoin(tmpdir(), "skill-router-test-"));
    writeFileSync(pathJoin(tmpDir, "pyproject.toml"), "[tool.pytest]");

    const saved = _getConfig();
    _setConfig({
      ...saved,
      mode: "inject",
      maxSkillsPerTask: 3,
      timeoutMs: 50,
    });
    const appendedEntries: any[] = [];
    const mockPi = {
      on() {},
      appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
    };

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      // Text doesn't mention python — a read-only task should NOT get python-design from markers
      const tasks = [{
        task: `Repo root: ${tmpDir}\n\nSearch for the error message in the codebase`,
        tools: ["read", "grep", "bash"],
      }];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, mockPi as any, { cwd: tmpDir });

      // No hits from rules → no skill
      assert.equal((tasks[0] as any).skill, undefined, "read-only task should not get skills injected from markers");
    } finally {
      _setConfig(saved);
      rmSync(tmpDir, { recursive: true });
    }
  });
});

describe("subagent routing: skills absent from catalog are skipped", () => {
  it("odin-design absent from catalog is not injected", async () => {
    const saved = _getConfig();
    _setConfig({
      ...saved,
      mode: "inject",
      maxSkillsPerTask: 3,
      timeoutMs: 50,
    });

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      // odin-design is not in the catalog
      assert.ok(!catalogNameSet.has("odin-design"), "precondition: odin-design not in catalog");
      const tasks = [{
        task: "Edit game.odin to fix the rendering",
        tools: ["edit"],
      }];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, { on() {}, appendEntry() {} } as any, {});

      const sp = (tasks[0] as any).skill?.join(",") ?? "";
      // Should get software-design (coding task) but not odin-design
      assert.ok(!sp.includes("odin-design"), "odin-design absent from catalog, should not appear");
      // But software-design should still be injected for coding tasks
      assert.ok(sp.includes("software-design"), "software-design should be injected");
    } finally {
      _setConfig(saved);
    }
  });
});

describe("subagent routing: maxSkillsPerTask cap holds", () => {
  it("caps at maxSkillsPerTask with language + software-design + Kev pick", async () => {
    const registry = fakeRegistry(() => 0.9);

    const saved = _getConfig();
    _setConfig({
      ...saved,
      mode: "inject",
      maxSkillsPerTask: 2, // cap at 2
      timeoutMs: 2000,
      threshold: 0.30,
    });

    const tmpDir = mkdtempSync(pathJoin(tmpdir(), "skill-router-test-"));
    writeFileSync(pathJoin(tmpDir, "pyproject.toml"), "[tool.pytest]");

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      // This text triggers python-design (from marker) + software-design (coding) + test-design (from enforcer "test")
      const tasks = [{
        task: `Repo root: ${tmpDir}\n\nWrite a unit test for the parser`,
        tools: ["edit", "bash"],
      }];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, { on() {}, appendEntry() {} } as any, { cwd: tmpDir, modelRegistry: registry });

      const sp = (tasks[0] as any).skill?.join(",") ?? "";
      const skillMatches = sp ? sp.split(",") : [];
      assert.ok(skillMatches.length <= 2, `should have at most 2 skills, got ${skillMatches.length}: ${skillMatches.join(", ")}`);
      // Language skills come first: python-design should be there
      assert.ok(skillMatches.includes("python-design"), "python-design should be first (language skill)");
    } finally {
      _setConfig(saved);
      rmSync(tmpDir, { recursive: true });
    }
  });
});

describe("subagent routing: shadow mode logs coding/languages without mutating", () => {
  it("logs coding and languages in shadow mode", async () => {
    const tmpDir = mkdtempSync(pathJoin(tmpdir(), "skill-router-test-"));
    writeFileSync(pathJoin(tmpDir, "pyproject.toml"), "[tool.pytest]");

    const saved = _getConfig();
    _setConfig({
      ...saved,
      mode: "shadow",
      maxSkillsPerTask: 3,
      timeoutMs: 50,
    });
    const appendedEntries: any[] = [];
    const mockPi = {
      on() {},
      appendEntry(type: string, data: any) { appendedEntries.push({ type, data }); },
    };

    try {
      const catalog = loadCatalog();
      const catalogNames = [...catalog.keys()];
      const catalogNameSet = new Set(catalogNames);
      const tasks = [{
        task: `Repo root: ${tmpDir}\n\nRefactor the tokenizer module`,
        tools: ["edit"],
      }];

      await routeEach(tasks, catalog, catalogNames, catalogNameSet, mockPi as any, { cwd: tmpDir });

      // Should NOT mutate
      assert.equal((tasks[0] as any).skill, undefined, "shadow mode does not mutate");

      const decision = appendedEntries.find(e => e.type === DECISION_ENTRY);
      assert.ok(decision, "decision logged");
      assert.equal(decision.data.coding, true, "coding flag logged");
      assert.ok(decision.data.languages.includes("python-design"), "languages logged");
      assert.equal(decision.data.mode, "shadow");
      assert.ok(decision.data.wouldInject.length > 0, "wouldInject populated");
    } finally {
      _setConfig(saved);
      rmSync(tmpDir, { recursive: true });
    }
  });
});


describe("subagent routing: input shapes and merging", () => {
  const setup = async () => {
    const registry = fakeRegistry(() => 0.9);
    const saved = _getConfig();
    _setConfig(makeCfg());
    const catalog = loadCatalog();
    const catalogNames = [...catalog.keys()];
    return { saved, args: [catalog, catalogNames, new Set(catalogNames), { on() {}, appendEntry() {} } as any, { modelRegistry: registry }] as const };
  };

  it("unions picks from tasks[] into top-level skill", async () => {
    const { saved, args } = await setup();
    try {
      const input: any = { tasks: [
        { agent: "worker", task: "Write a unit test for the parser module" },
        { agent: "worker", task: "What is the weather today?" },
      ] };
      await routeSubagentSkills(input, ...args);
      assert.ok(Array.isArray(input.skill) && input.skill.includes("test-design"));
      assert.equal(input.tasks[0].systemPrompt, undefined);
    } finally { _setConfig(saved); }
  });

  it("scores chain steps including parallel items", async () => {
    const { saved, args } = await setup();
    try {
      const input: any = { chain: [
        { agent: "scout", task: "What is the weather today?" },
        { parallel: [{ agent: "worker", task: "Write a unit test for the parser module" }] },
      ] };
      await routeSubagentSkills(input, ...args);
      assert.ok(input.skill?.includes("test-design"));
    } finally { _setConfig(saved); }
  });

  it("leaves skill:false alone and dedupes existing array", async () => {
    const { saved, args } = await setup();
    try {
      const off: any = { task: "Write a unit test for the parser module", skill: false };
      await routeSubagentSkills(off, ...args);
      assert.equal(off.skill, false);
      const arr: any = { task: "Write a unit test for the parser module", skill: ["test-design"] };
      await routeSubagentSkills(arr, ...args);
      assert.equal(arr.skill.filter((n: string) => n === "test-design").length, 1);
    } finally { _setConfig(saved); }
  });
});

// ── Frontmatter routing keys ────────────────────────────────────────

const VECTORS_PATH = join(
  homedir(), ".pi", "agent", "skill-profiles", "all", "skill-creator", "references", "routing-vectors.json",
);

function loadVectors(): any {
  if (!existsSync(VECTORS_PATH)) {
    assert.fail(`routing vectors missing at ${VECTORS_PATH}; install the skill catalog (skill-creator/references/routing-vectors.json)`);
  }
  return JSON.parse(readFileSync(VECTORS_PATH, "utf-8"));
}

describe("routing vectors", () => {
  it("frontmatter vectors", () => {
    const vectors = loadVectors();
    for (const v of vectors.frontmatter) {
      const got = parseFrontmatterFull(v.text);
      const keys = Object.keys(v.expect);
      if (keys.length === 0) {
        assert.deepEqual(got, {}, JSON.stringify(v.text));
        continue;
      }
      for (const k of keys) {
        assert.deepEqual(got[k], v.expect[k], `${k} in ${JSON.stringify(v.text)}`);
      }
    }
  });

  it("keyword vectors", () => {
    const vectors = loadVectors();
    for (const v of vectors.keywords) {
      if (v.invalid) {
        assert.throws(() => compileKeywords(v.spec), undefined, `spec ${JSON.stringify(v.spec)} should be invalid`);
        continue;
      }
      assert.equal(compileKeywords(v.spec).test(v.text), v.match, `${JSON.stringify(v.spec)} vs ${JSON.stringify(v.text)}`);
    }
  });
});

describe("route-prompt from frontmatter", () => {
  it("keyword hit scores 0.75 and name hit scores 1.0", () => {
    const cat = loadCatalog(makeTmpCatalog({ alpha: { routePrompt: "frobnicate" }, beta: {} }));
    const names = [...cat.keys()];
    assert.equal(scorePrompt("please frobnicate the widget", names, undefined, cat).get("alpha"), SCORE_ROUTE_PROMPT);
    assert.equal(scorePrompt("use alpha and frobnicate", names, undefined, cat).get("alpha"), SCORE_NAMED);
    assert.equal(scorePrompt("nothing relevant", names, undefined, cat).size, 0);
  });

  it("manual skills are excluded from scores and the names list", () => {
    const cat = loadCatalog(makeTmpCatalog({ alpha: {}, gamma: { manual: true, routePrompt: "frobnicate" } }));
    assert.equal(cat.get("gamma")!.manual, true);
    const scores = scorePrompt("use gamma to frobnicate", [...cat.keys()], undefined, cat);
    assert.ok(!scores.has("gamma"));
    const block = buildNamesOnlyList(cat);
    assert.ok(block.includes("alpha"));
    assert.ok(!block.includes("gamma"));
  });

  it("invalid route-prompt warns once and is ignored", () => {
    const dir = makeTmpCatalog({ badone: { routePrompt: "**" } });
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...a: any[]) => { warns.push(a.join(" ")); };
    try {
      const cat = loadCatalog(dir);
      loadCatalog(dir);
      assert.equal(warns.length, 1);
      assert.ok(warns[0].includes("badone"));
      assert.equal(cat.get("badone")!.keywords, undefined);
      assert.equal(scorePrompt("anything **", ["badone"], undefined, cat).size, 0);
    } finally { console.warn = orig; }
  });

  it("full description reaches the Kev question", async () => {
    const long = "Synthetic description. " + "word ".repeat(200) + "TAILMARK";
    const cat = loadCatalog(makeTmpCatalog({ alpha: { description: long } }));
    const registry = fakeRegistry(() => 0.9);
    await queryKev(new Map([["alpha", 0.75]]), cat, "state", makeCfg(), registry);
    assert.ok(registry.calls[0].context.questions.alpha.instructions.includes("TAILMARK"));
  });

  it("installed catalog routes the former enforcer skills; planner is manual", () => {
    const cat = loadCatalog(join(homedir(), ".pi", "agent", "skill-profiles", "all"));
    assert.ok(cat.size > 0, "installed catalog missing");
    const names = [...cat.values()].filter((e) => !e.manual).map((e) => e.name);
    assert.equal(scorePrompt("please amend my last commit", names, undefined, cat).get("git-commit"), SCORE_ROUTE_PROMPT);
    assert.ok(scorePrompt("write a helm chart", names, undefined, cat).has("helm"));
    assert.equal(scorePrompt("edit values.yaml", names, undefined, cat).get("helm"), SCORE_ROUTE_PROMPT);
    assert.equal(cat.get("planner")!.manual, true);
    assert.ok(!scorePrompt("planner plan this", names, undefined, cat).has("planner"));
    assert.ok(!buildNamesOnlyList(cat).includes("planner"));
  });
});

describe("path and command matchers", () => {
  it("glob vectors", () => {
    for (const v of loadVectors().globs) {
      if (v.invalid) { assert.throws(() => compileGlobs(v.spec)); continue; }
      assert.equal(matchPath(compileGlobs(v.spec), v.path, v.root), v.match, `${v.spec} vs ${v.path}`);
    }
  });

  it("command vectors", () => {
    for (const v of loadVectors().commands) {
      if (v.invalid) { assert.throws(() => compileCommands(v.spec)); continue; }
      assert.equal(matchCommand(compileCommands(v.spec), v.command), v.match, `${v.spec} vs ${v.command}`);
    }
  });

  it("empty specs throw", () => {
    assert.throws(() => compileGlobs("  "));
    assert.throws(() => compileCommands(""));
  });

  it("resolveToolPath handles relative, absolute, ~, @ and worktrees", () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "route-paths-")));
    const repo = join(tmp, "repo");
    mkdirSync(join(repo, "sub"), { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    const wt = join(tmp, "wt");
    mkdirSync(join(wt, "pkg"), { recursive: true });
    writeFileSync(join(wt, ".git"), "gitdir: /x\n");

    const rel = resolveToolPath("sub/a.ts", repo);
    assert.deepEqual(rel, { abs: join(repo, "sub/a.ts"), root: repo, rel: "sub/a.ts" });
    assert.deepEqual(resolveToolPath(join(repo, "b.ts"), tmp), { abs: join(repo, "b.ts"), root: repo, rel: "b.ts" });
    assert.equal(resolveToolPath("@sub/a.ts", repo).rel, "sub/a.ts");
    assert.deepEqual(resolveToolPath("pkg/c.ts", wt), { abs: join(wt, "pkg/c.ts"), root: wt, rel: "pkg/c.ts" });
    assert.equal(resolveToolPath("sub/a\u00A0b.ts", repo).abs, join(repo, "sub/a b.ts"));
    assert.equal(resolveToolPath("~/zz-nonexistent/x.ts", tmp).abs, join(homedir(), "zz-nonexistent/x.ts"));
    assert.equal(resolveToolPath("@~/zz-nonexistent/x.ts", tmp).abs, join(homedir(), "zz-nonexistent/x.ts"));
    assert.equal(resolveToolPath("/", tmp).root, undefined);
  });

  it("buildRouteIndex skips manual skills and warns once for invalid entries", () => {
    const dir = makeTmpCatalog({
      zpaths: { routePaths: "**/*.zz", routeCommands: "zcmd" },
      zbad: { routePaths: "   " },
      zmanual: { routePaths: "**/*.q", manual: true },
    });
    const cat = loadCatalog(dir);
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (m: string) => { warns.push(String(m)); };
    try {
      const idx = buildRouteIndex(cat);
      buildRouteIndex(cat);
      assert.ok(idx.has("zpaths"));
      assert.ok(!idx.has("zbad"));
      assert.ok(!idx.has("zmanual"));
      assert.ok(matchPath(idx.get("zpaths")!.paths!, "a/b.zz"));
      assert.ok(matchCommand(idx.get("zpaths")!.commands!, "zcmd --x"));
      assert.equal(warns.filter((w) => w.includes("zbad")).length, 1);
    } finally { console.warn = orig; }
  });
});

describe("edit/command gate", () => {
  const tr = (text: string, isError = true) => ({ type: "message", message: { role: "toolResult", isError, content: [{ type: "text", text }] } });

  function setup(skills: Record<string, any>, max = 3) {
    const prev = _getConfig();
    const dir = realpathSync(makeTmpCatalog(skills));
    _setConfig({ ...prev, catalog: dir, mode: "inject", maxSkillsPerTask: max });
    const handlers: Record<string, Function> = {};
    skillRouter({ on: (n: string, h: Function) => { handlers[n] = h; } } as any);
    _setConfig({ ...prev, catalog: dir, mode: "inject", maxSkillsPerTask: max });
    let entries: any[] = [];
    let throws = false;
    const ctx = {
      cwd: dir,
      sessionManager: { buildContextEntries: () => { if (throws) throw new Error("boom"); return entries; } },
    };
    return {
      handlers, ctx, restore: () => _setConfig(prev),
      setEntries: (e: any[]) => { entries = e; },
      setThrows: (t: boolean) => { throws = t; },
      call: (toolName: string, input: any) => handlers.tool_call({ toolName, input }, ctx),
    };
  }
  const SK = {
    "python-design": { routePaths: "**/*.py" },
    "software-design": { routePaths: "**/*.py **/*.ts" },
    deployer: { routeCommands: "deployctl" },
    hidden: { routePaths: "**/*.py", manual: true },
    "git-commit": { routeCommands: "git-commit-never" },
  };

  it("blocks the first .py edit with bodies; passes once the result is in context", async () => {
    const t = setup(SK);
    try {
      const r = await t.call("edit", { path: "a.py" });
      assert.ok(r.block);
      assert.ok(r.reason.startsWith(`${SKILLS_CALL_MARKER} python-design, software-design\n`));
      assert.ok(r.reason.includes('<skill name="python-design"'));
      assert.ok(r.reason.includes('<skill name="software-design"'));
      assert.ok(!r.reason.includes('name="hidden"'));
      t.setEntries([tr(r.reason)]);
      await t.handlers.turn_start({}, t.ctx);
      assert.equal(await t.call("edit", { path: "b.py" }), undefined);
      // compaction: earlier result gone
      t.setEntries([]);
      assert.ok((await t.call("edit", { path: "b.py" }))?.block);
    } finally { t.restore(); }
  });

  it("siblings in one turn get a short block; turn_start resets", async () => {
    const t = setup(SK);
    try {
      const a = await t.call("edit", { path: "a.py" });
      const b = await t.call("write", { path: "b.py" });
      const c = await t.call("edit", { path: "c.py" });
      assert.ok(a.reason.includes("<skill name="));
      for (const x of [b, c]) {
        assert.ok(x.block);
        assert.ok(x.reason.startsWith("[skill-router] python-design, software-design delivered in a sibling call"));
        assert.ok(!x.reason.includes("<skill name="));
      }
      await t.handlers.turn_start({}, t.ctx);
      assert.ok((await t.call("edit", { path: "d.py" })).reason.includes("<skill name="));
    } finally { t.restore(); }
  });

  it("delivers only the new skills when some were already delivered", async () => {
    const t = setup(SK);
    try {
      await t.call("edit", { path: "a.ts" }); // software-design
      const r = await t.call("edit", { path: "b.py" });
      assert.ok(r.reason.startsWith(`${SKILLS_CALL_MARKER} python-design\n`));
      assert.ok(!r.reason.includes('name="software-design"'));
    } finally { t.restore(); }
  });

  it("skillsInContext recognises the marker only on erroring, prefixed results", () => {
    const text = `${SKILLS_CALL_MARKER} alpha, beta\nApply...\n<skill name="zzz">`;
    assert.deepEqual([...skillsInContext([tr(text)])].sort(), ["alpha", "beta"]);
    assert.equal(skillsInContext([tr(text, false)]).size, 0);
    assert.equal(skillsInContext([tr("note: " + text)]).size, 0);
  });

  it("then_run command matches route-commands; bash too", async () => {
    const t = setup(SK);
    try {
      const r = await t.call("edit", { path: "x.txt", then_run: { command: "deployctl up" } });
      assert.ok(r.reason.startsWith(`${SKILLS_CALL_MARKER} deployer\n`));
      await t.handlers.turn_start({}, t.ctx);
      assert.ok((await t.call("bash", { command: "deployctl up" }))?.block);
    } finally { t.restore(); }
  });

  it("git commit is handled by the commit gate only", async () => {
    const t = setup({ ...SK, deployer: { routeCommands: "git" } });
    try {
      const r = await t.call("bash", { command: "git commit -m x" });
      assert.ok(r.reason.startsWith(GIT_COMMIT_SKILL_MARKER));
      assert.ok(!r.reason.includes("deployer"));
    } finally { t.restore(); }
  });

  it("fails open when the gate throws", async () => {
    const t = setup(SK);
    try {
      t.setThrows(true);
      assert.equal(await t.call("edit", { path: "a.py" }), undefined);
    } finally { t.restore(); }
  });

  it("caps at maxSkillsPerTask and ignores manual skills", async () => {
    const t = setup({ aa: { routePaths: "**/*.py" }, bb: { routePaths: "**/*.py" }, cc: { routePaths: "**/*.py" }, mm: { routePaths: "**/*.py", manual: true } }, 2);
    try {
      const r = await t.call("edit", { path: "a.py" });
      assert.ok(r.reason.startsWith(`${SKILLS_CALL_MARKER} aa, bb\n`));
      assert.ok(!r.reason.includes('name="cc"') && !r.reason.includes('name="mm"'));
    } finally { t.restore(); }
  });

  it("no match returns undefined", async () => {
    const t = setup(SK);
    try {
      assert.equal(await t.call("edit", { path: "a.md" }), undefined);
      assert.equal(await t.call("bash", { command: "ls" }), undefined);
    } finally { t.restore(); }
  });
});

describe("bashWriteTargets", () => {
  it("finds redirect, tee and sed -i targets", () => {
    assert.deepEqual(bashWriteTargets("cat > a.py <<'E'\nprint(1)\nE"), ["a.py"]);
    assert.deepEqual(bashWriteTargets("echo x >> b.nix"), ["b.nix"]);
    assert.deepEqual(bashWriteTargets("echo x >| b.nix"), ["b.nix"]);
    assert.deepEqual(bashWriteTargets("cmd &> o.py"), ["o.py"]);
    assert.deepEqual(bashWriteTargets("printf x | tee -a c.py"), ["c.py"]);
    assert.deepEqual(bashWriteTargets("tee d.py e.py"), ["d.py", "e.py"]);
    assert.deepEqual(bashWriteTargets("sudo tee --append d.py"), ["d.py"]);
    assert.deepEqual(bashWriteTargets("sed -i 's/a/b/' e.py"), ["e.py"]);
    assert.deepEqual(bashWriteTargets("sed -i.bak 's/a/b/' f.py g.py"), ["f.py", "g.py"]);
    assert.deepEqual(bashWriteTargets("sed -Ei 's/a/b/' f.py"), ["f.py"]);
    assert.deepEqual(bashWriteTargets("sed --in-place=.b 's/a/b/' f.py"), ["f.py"]);
    assert.deepEqual(bashWriteTargets("sed -i -e 's/a/b/' f.py"), ["f.py"]);
    assert.deepEqual(bashWriteTargets("sed -n 's/a/b/p' f.py"), []);
    assert.deepEqual(bashWriteTargets("mkdir -p x && cat > src/x.py <<'E'\nhi\nE\nuv run pytest"), ["src/x.py"]);
  });

  it("ignores non-writes", () => {
    for (const c of [
      "cat <<'E'\necho > x.py\nE",
      "echo 'a > x.py'", 'echo "a > x.py"', "ls # > x.py",
      "cmd 2>&1", "cmd >/dev/null", "cmd > /dev/stderr", "cmd >&2", "cmd 2>/dev/null", "cmd 1>>x.log", "cmd 2> err.py", "cat < x.py", "cat <<E\nhi\nE",
      'echo > "my file.py"', "tee 'q.py'",
    ]) assert.deepEqual(bashWriteTargets(c), [], c);
  });

  it("resolves against cwd and a leading cd", () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "bash-writes-")));
    mkdirSync(join(tmp, ".git"));
    const [a] = bashWriteAbsTargets("cd pkg && cat > src/a.py <<'E'\nx\nE", tmp);
    assert.deepEqual(a, { abs: join(tmp, "pkg/src/a.py"), root: tmp, rel: "pkg/src/a.py" });
    assert.equal(bashWriteAbsTargets("echo > /abs/z.py", tmp)[0].abs, "/abs/z.py");
  });
});

describe("edit/command gate: bash writes", () => {
  it("blocks a heredoc write via bash, then passes once delivered", async () => {
    const prev = _getConfig();
    const dir = realpathSync(makeTmpCatalog({ "python-design": { routePaths: "**/*.py" } }));
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "bash-gate-")));
    mkdirSync(join(repo, ".git"));
    _setConfig({ ...prev, catalog: dir, mode: "inject" });
    const handlers: Record<string, Function> = {};
    skillRouter({ on: (n: string, h: Function) => { handlers[n] = h; } } as any);
    _setConfig({ ...prev, catalog: dir, mode: "inject" });
    let entries: any[] = [];
    const ctx = { cwd: repo, sessionManager: { buildContextEntries: () => entries } };
    try {
      const command = "cd pkg && cat > src/a.py <<'E'\nprint(1)\nE";
      const r = await handlers.tool_call({ toolName: "bash", input: { command } }, ctx);
      assert.ok(r.block);
      assert.ok(r.reason.startsWith(`${SKILLS_CALL_MARKER} python-design\n`));
      entries = [{ type: "message", message: { role: "toolResult", isError: true, content: [{ type: "text", text: r.reason }] } }];
      assert.equal(await handlers.tool_call({ toolName: "bash", input: { command } }, ctx), undefined);
    } finally { _setConfig(prev); }
  });
});

// ── Role table: allowed skill types per child role ──────────────────

describe("role table", () => {
  const ROLE_TYPES = {
    "failure-path-reviewer": ["design", "reference", "technique"],
    "correctness-reviewer": ["design", "reference", "technique"],
  };
  const roleSkills: Record<string, SynthSkill> = {
    "git-commit": { type: "process", routePrompt: "commit" },
    "software-design": { type: "design", routePrompt: "commit" },
    "plain-skill": { routePrompt: "commit" },
  };
  const registry = fakeRegistry(() => 0.9);

  /** Run one before_agent_start; returns the skill names the router injected. */
  async function inject(prompt: string, opts: { roleTypes?: Record<string, string[]>; sessionName?: string } = {}): Promise<string[]> {
    const saved = _getConfig();
    const dir = makeTmpCatalog(roleSkills);
    const cfg = { ...saved, catalog: dir, mode: "inject" as const, roleTypes: opts.roleTypes ?? ROLE_TYPES, maxSkillsPerTurn: 5 };
    _setConfig(cfg);
    const handlers: Record<string, Function> = {};
    const appended: any[] = [];
    skillRouter({
      on(e: string, h: Function) { handlers[e] = h; },
      appendEntry(type: string, data: any) { appended.push({ type, data }); },
      getSessionName: () => opts.sessionName,
    } as any);
    _setConfig(cfg);
    try {
      await handlers["before_agent_start"](
        { prompt, systemPrompt: "Base" },
        { sessionManager: { buildContextEntries: () => [] }, modelRegistry: registry },
      );
      return appended.find((e) => e.type === DECISION_ENTRY).data.injected.slice().sort();
    } finally {
      _setConfig(saved);
    }
  }

  it("loadCatalog reads the top-level type", () => {
    const catalog = loadCatalog(makeTmpCatalog(roleSkills));
    assert.equal(catalog.get("git-commit")!.type, "process");
    assert.equal(catalog.get("software-design")!.type, "design");
    assert.equal(catalog.get("plain-skill")!.type, undefined);
  });

  it("workflow failure-path-reviewer child gets no process skill", async () => {
    const prompt = "# Failure Path Reviewer\n\nWorkflow phase: Review\nTask label: failure-path-reviewer:t1:p1\nReview the commit";
    assert.deepEqual(await inject(prompt), ["plain-skill", "software-design"]);
  });

  it("workflow child with an agentType without a profile is restricted too", async () => {
    const prompt = "Act as workflow subagent type: correctness-reviewer\nTask label: pass 1\nReview the commit";
    assert.deepEqual(await inject(prompt), ["plain-skill", "software-design"]);
  });

  it("subagent child is identified by its session name", async () => {
    assert.deepEqual(
      await inject("Review the commit", { sessionName: "failure-path-reviewer: Review the commit" }),
      ["plain-skill", "software-design"],
    );
  });

  it("coder child receives the same skills as without a table", async () => {
    const prompt = "Workflow phase: Code\nTask label: coder:t1\nImplement the commit";
    const withTable = await inject(prompt);
    assert.deepEqual(withTable, await inject(prompt, { roleTypes: {} }));
    assert.deepEqual(withTable, ["git-commit", "plain-skill", "software-design"]);
    assert.deepEqual(await inject("Implement the commit", { sessionName: "coder: Implement the commit" }), withTable);
  });

  it("main session routing is unchanged", async () => {
    const withTable = await inject("please commit this");
    assert.deepEqual(withTable, await inject("please commit this", { roleTypes: {} }));
    assert.deepEqual(withTable, ["git-commit", "plain-skill", "software-design"]);
  });

  it("resolveChildRole only returns table roles", () => {
    const cfg = { ..._getConfig(), roleTypes: ROLE_TYPES } as RouterConfig;
    assert.equal(resolveChildRole("Task label: failure-path-reviewer:x:p2\nbody", undefined, cfg), "failure-path-reviewer");
    assert.equal(resolveChildRole("body", "workflow:abc123 correctness-reviewer:t:p1", cfg), "correctness-reviewer");
    assert.equal(resolveChildRole("Task label: coder:x", undefined, cfg), undefined);
    assert.equal(resolveChildRole("Task label: constructor:x", "constructor", cfg), undefined);
    assert.equal(resolveChildRole("plain prompt", undefined, cfg), undefined);
  });

  it("subagent tool call: a failure-path-reviewer task gets no process skill; a coder task is unchanged", async () => {
    const saved = _getConfig();
    const catalog = loadCatalog(makeTmpCatalog(roleSkills));
    const names = [...catalog.keys()];
    _setConfig({ ...saved, mode: "inject", roleTypes: ROLE_TYPES, maxSkillsPerTurn: 5 });
    const run = async (input: any) => {
      await routeSubagentSkills(input, catalog, names, new Set(names), { on() {}, appendEntry() {} } as any, { modelRegistry: registry });
      return (input.skill ?? []).slice().sort();
    };
    try {
      assert.deepEqual(await run({ agent: "failure-path-reviewer", task: "Review the commit" }), ["plain-skill", "software-design"]);
      assert.deepEqual(await run({ agent: "coder", task: "Implement the commit" }), ["git-commit", "plain-skill", "software-design"]);
      assert.deepEqual(await run({ task: "Implement the commit" }), ["git-commit", "plain-skill", "software-design"]);
      // call-wide field: a restricted task in the call restricts the whole call
      assert.deepEqual(
        await run({ tasks: [{ agent: "coder", task: "Implement the commit" }, { agent: "correctness-reviewer", task: "Review the commit" }] }),
        ["plain-skill", "software-design"],
      );
    } finally {
      _setConfig(saved);
    }
  });

  describe("config validator", () => {
    const load = (raw: any): { cfg: RouterConfig; warning: string } => {
      const savedHome = process.env.HOME;
      const home = mkdtempSync(join(tmpdir(), "sr-home-"));
      mkdirSync(join(home, ".pi/agent"), { recursive: true });
      writeFileSync(join(home, ".pi/agent/skill-router.json"), JSON.stringify(raw));
      const origWarn = console.warn;
      let warning = "";
      console.warn = (m: string) => { warning += m; };
      process.env.HOME = home;
      try {
        return { cfg: loadConfig(), warning };
      } finally {
        console.warn = origWarn;
        process.env.HOME = savedHome;
      }
    };

    it("accepts a valid table", () => {
      assert.deepEqual(load({ roleTypes: ROLE_TYPES }).cfg.roleTypes, ROLE_TYPES);
    });

    it("defaults to an empty table", () => {
      assert.deepEqual(load({}).cfg.roleTypes, {});
    });

    it("rejects an entry with an unknown type and keeps the valid ones", () => {
      const { cfg } = load({ roleTypes: { "failure-path-reviewer": ["design", "bogus"], "correctness-reviewer": ["design"] } });
      assert.deepEqual(cfg.roleTypes, { "correctness-reviewer": ["design"] });
    });

    it("rejects a table that is not an object and an entry that is not an array", () => {
      assert.deepEqual(load({ roleTypes: ["design"] }).cfg.roleTypes, {});
      assert.deepEqual(load({ roleTypes: { coder: "design" } }).cfg.roleTypes, {});
    });
  });
});
