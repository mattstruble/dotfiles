/**
 * decider — registers the configured System One decider as the pi decision
 * model `decider/default` (model type `classifier`).
 *
 * Other extensions and codemode `models.classify` can then call the decider
 * without knowing which service sits behind it. The name is the same on every
 * host; the real model name goes only into the request body.
 *
 * Config: ~/.pi/agent/decider.json (url, path, model, apiKeyCommand, timeoutMs).
 * `"enabled": false` registers no model (verifier-off): skill-router then uses
 * its rule fallback at once.
 * No pi packages are imported at runtime, so the tests run without node_modules.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// ── Config ──────────────────────────────────────────────────────────

export interface DeciderConfig {
  url: string;
  path: string;
  model: string;
  apiKeyCommand: string | null;
  timeoutMs: number;
}

export const DEFAULT_CONFIG: DeciderConfig = {
  url: "http://127.0.0.1:8008",
  path: "/v1/systemone",
  model: "kev-latest",
  apiKeyCommand: null,
  timeoutMs: 5000,
};

export const PROVIDER_ID = "decider";
export const MODEL_ID = "default";
export const API_ID = "decider-system-one";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** Validate decider.url: must be http or https; plain http only for loopback. */
export function validateDeciderUrl(url: string): { ok: boolean; disable: boolean; warn?: string } {
  let parsed: URL;
  try { parsed = new URL(url); } catch {
    return { ok: false, disable: true, warn: `invalid URL '${url}'` };
  }
  const scheme = parsed.protocol; // includes trailing colon
  if (scheme !== "http:" && scheme !== "https:") {
    return { ok: false, disable: true, warn: `scheme '${scheme}' not allowed (use http: or https:)` };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (scheme === "http:" && !LOOPBACK_HOSTS.has(host)) {
    return { ok: false, disable: true, warn: `plain http to non-loopback host '${host}' is not allowed` };
  }
  if (scheme === "https:" && !LOOPBACK_HOSTS.has(host)) {
    return { ok: true, disable: false, warn: `prompt text will leave the machine (https to ${host})` };
  }
  return { ok: true, disable: false };
}

export interface LoadedConfig {
  cfg: DeciderConfig;
  /** True when the config is unusable (bad URL) or `enabled` is false; the provider is then not registered. */
  disabled: boolean;
  warnings: string[];
}

/** Merge a parsed JSON value over the defaults; bad fields keep their default and produce a warning. */
export function parseConfig(raw: unknown): LoadedConfig {
  const cfg: DeciderConfig = { ...DEFAULT_CONFIG };
  const warnings: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    warnings.push("config is not a JSON object; using defaults");
    return { cfg, disabled: false, warnings };
  }
  const r = raw as Record<string, unknown>;
  if (r.enabled === false) return { cfg, disabled: true, warnings };
  if (r.enabled !== undefined && r.enabled !== true) warnings.push("enabled: expected boolean; using default (enabled)");
  for (const k of ["url", "path", "model"] as const) {
    if (r[k] === undefined) continue;
    if (typeof r[k] === "string" && (r[k] as string).length > 0) cfg[k] = r[k] as string;
    else warnings.push(`${k}: expected non-empty string; using default`);
  }
  if (r.apiKeyCommand !== undefined) {
    if (r.apiKeyCommand === null) cfg.apiKeyCommand = null;
    else if (typeof r.apiKeyCommand === "string" && r.apiKeyCommand.trim()) cfg.apiKeyCommand = r.apiKeyCommand;
    else warnings.push("apiKeyCommand: expected string or null; using default");
  }
  if (r.timeoutMs !== undefined) {
    if (typeof r.timeoutMs === "number" && Number.isFinite(r.timeoutMs) && r.timeoutMs > 0) cfg.timeoutMs = r.timeoutMs;
    else warnings.push("timeoutMs: expected positive number; using default");
  }
  cfg.url = cfg.url.replace(/\/+$/, "");
  if (!cfg.path.startsWith("/")) cfg.path = `/${cfg.path}`;
  const urlCheck = validateDeciderUrl(cfg.url);
  if (urlCheck.warn) warnings.push(`url: ${urlCheck.warn}`);
  return { cfg, disabled: urlCheck.disable, warnings };
}

/** Read decider.json; a missing file gives the defaults, unreadable JSON gives the defaults plus a warning. */
export function loadConfig(configPath = join(process.env.HOME ?? "", ".pi/agent/decider.json")): LoadedConfig {
  if (!existsSync(configPath)) return { cfg: { ...DEFAULT_CONFIG }, disabled: false, warnings: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf-8"));
  } catch (e: any) {
    return { cfg: { ...DEFAULT_CONFIG }, disabled: false, warnings: [`${configPath}: ${e?.message ?? "unreadable"}; using defaults`] };
  }
  return parseConfig(raw);
}

// ── Auth ────────────────────────────────────────────────────────────

const execFileAsync = promisify(execFile);
// Command tokens are reused for 5 min, so the command stays off the hot path.
const TOKEN_TTL_MS = 5 * 60_000;
const TOKEN_COMMAND_TIMEOUT_MS = 10_000;
const _tokenCache = new Map<string, { token: string; expiresAt: number }>();

export function _clearTokenCache(): void {
  _tokenCache.clear();
}

/** Bearer from decider.apiKeyCommand (cached per command; failures are not cached). */
export async function commandToken(cmd: string): Promise<string> {
  const cached = _tokenCache.get(cmd);
  if (cached && cached.expiresAt > Date.now()) return cached.token;
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync("/bin/sh", ["-c", cmd], { timeout: TOKEN_COMMAND_TIMEOUT_MS }));
  } catch (e: any) {
    throw new Error(`apiKeyCommand failed (${e?.code ?? e?.signal ?? "error"})`);
  }
  const token = stdout.trim();
  if (!token) throw new Error("apiKeyCommand printed no token");
  _tokenCache.set(cmd, { token, expiresAt: Date.now() + TOKEN_TTL_MS });
  return token;
}

// ── Classify ────────────────────────────────────────────────────────

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export interface ClassifyDeps {
  fetch?: FetchFn;
  token?: (cmd: string) => Promise<string>;
}

type Questions = Record<string, any>;

/** Public questions → wire questions: `bool` is `noul` on the wire. Other types pass through. */
export function buildRequestBody(cfg: DeciderConfig, context: { state: unknown; questions: Questions }) {
  const questions = Object.fromEntries(
    Object.entries(context.questions).map(([id, q]) => [id, q?.type === "bool" ? { ...q, type: "noul" } : q]),
  );
  return { state: context.state, model: cfg.model, questions };
}

/** Wire response → public answers (bool only), plus usage when reported. Throws on a malformed response. */
export function parseResponse(data: any, questions: Questions) {
  if (!data?.answers || typeof data.answers !== "object") throw new Error("malformed response: missing answers");
  const answers: Record<string, { type: "bool"; probability: number }> = {};
  for (const [id, q] of Object.entries(questions)) {
    if (q?.type !== "bool") throw new Error(`unsupported question type '${q?.type}' for ${id} (bool only)`);
    const p = data.answers[id]?.noul;
    if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1) throw new Error(`invalid noul for ${id}: ${JSON.stringify(p)}`);
    answers[id] = { type: "bool", probability: p };
  }
  let usage: any;
  const u = data.usage;
  if (u && typeof u === "object" && (u.input_tokens !== undefined || u.output_tokens !== undefined)) {
    const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    const input = count(u.input_tokens);
    const output = count(u.output_tokens);
    usage = {
      input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
  }
  return { answers, usage };
}

/** Reject when `signal` fires, so a slow token command cannot outlive the request budget. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** One System One request, no retries. Never throws; failures come back as stopReason `error` or `aborted`. */
export async function classifyWith(
  cfg: DeciderConfig,
  model: { api?: string; provider?: string; id?: string },
  context: { state: unknown; questions: Questions },
  options: { signal?: AbortSignal } | undefined,
  deps: ClassifyDeps = {},
): Promise<any> {
  const out: any = {
    api: model?.api ?? API_ID,
    provider: model?.provider ?? PROVIDER_ID,
    model: model?.id ?? MODEL_ID,
    answers: {},
    stopReason: "stop",
    timestamp: Date.now(),
  };
  const callerSignal = options?.signal;
  try {
    for (const [id, q] of Object.entries(context.questions)) {
      if (q?.type !== "bool") throw new Error(`unsupported question type '${q?.type}' for ${id} (bool only)`);
    }
    const signal = AbortSignal.any(callerSignal ? [callerSignal, AbortSignal.timeout(cfg.timeoutMs)] : [AbortSignal.timeout(cfg.timeoutMs)]);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (cfg.apiKeyCommand) {
      headers["Authorization"] = `Bearer ${await raceAbort((deps.token ?? commandToken)(cfg.apiKeyCommand), signal)}`;
    }
    const doFetch: FetchFn = deps.fetch ?? ((u, i) => fetch(u, i));
    const resp = await doFetch(`${cfg.url}${cfg.path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(buildRequestBody(cfg, context)),
      signal,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    let data: any;
    try { data = await resp.json(); } catch { throw new Error("non-JSON response body"); }
    const { answers, usage } = parseResponse(data, context.questions);
    out.answers = answers;
    if (usage) out.usage = usage;
    return out;
  } catch (e: any) {
    out.stopReason = callerSignal?.aborted ? "aborted" : "error";
    const timedOut = e?.name === "TimeoutError";
    out.errorMessage = `decider error: ${timedOut ? `timed out after ${cfg.timeoutMs}ms` : (e?.message ?? String(e))}`;
    return out;
  }
}

// ── Extension ───────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  const { cfg, disabled, warnings } = loadConfig();
  for (const w of warnings) console.warn(`[decider] ${w}`);
  if (disabled) return;

  pi.registerProvider(PROVIDER_ID, {
    // A literal, so getAvailableOfType("classifier") lists the model on every host. Auth is per request.
    apiKey: "unused",
    baseUrl: cfg.url,
    models: [
      {
        type: "classifier",
        id: MODEL_ID,
        name: "Decider",
        api: API_ID,
        baseUrl: cfg.url,
        input: ["text"],
        contextWindow: 32768,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    classifiers: {
      [API_ID]: { classify: (model, context, options) => classifyWith(cfg, model, context as any, options) },
    },
  });
}
