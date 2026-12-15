import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldShow } from "./statusline.ts";

test("allowlisted keys show with a non-empty value", () => {
  for (const k of ["review", "preflight", "wf:abc123", "wf:my-workflow"]) {
    assert.equal(shouldShow(k, "something"), true, k);
  }
});

test("other keys are hidden", () => {
  for (const k of ["lsp", "pi-effort-thinking", "pi-cache-stats", "pix-optimizer", "mcp", "ponytail", "unknown"]) {
    assert.equal(shouldShow(k, "something"), false, k);
  }
});

test("empty values are hidden for every key", () => {
  for (const k of ["review", "preflight", "wf:abc", "lsp", "unknown"]) {
    for (const v of ["", "  ", "\x1b[2m\x1b[0m", undefined]) assert.equal(shouldShow(k, v), false, `${k}:${v}`);
  }
});

test("mcp-auth is off the allowlist", () => {
  // mcp-auth only carries "Authenticating <server>...", no problem/normal split.
  assert.equal(shouldShow("mcp-auth", "Authenticating foo..."), false);
});

test("pi-permission-system shows auto-approve and hides when cleared", () => {
  assert.equal(shouldShow("pi-permission-system", "auto-approve"), true);
  assert.equal(shouldShow("pi-permission-system", ""), false);
});
