import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// lsp-access — Pi extension
// The pi-lsp `lsp` tool takes its path in `filePath`; pi-permission-system reads only `path` unless an
// extractor is registered, so without this the path/external_directory deny rules never see lsp calls.
// The package classifies an extension tool's path as both read and write, so a bare extractor would hold lsp to the
// write rules (bare `path` expands to path_read and path_write, most restrictive wins) and to external_directory_write
// (ask outside cwd). It has no way to declare a tool read-only, and a config rule is path-keyed (allowing the write
// surface would open it to the write tool), so the extractor hides the path when `path_read` and
// `external_directory_read` already allow it, exactly what `read` is held to.
//
// The pi-lsp source-line patch appends the source text of each location to the result. It reads the file only when
// the per-session function registered below (the same read verdict, keyed by session id in a process-wide map)
// allows the absolute path; with none registered, no source line is attached.
// Known limit: hover text comes from the language server and can still show a docstring from a denied file.

const SESSION_SERVICES = Symbol.for("@gotgenes/pi-permission-system:session-services");
// Read by the patched pi-lsp (tools.ts): session id -> (absolute path) => read allowed.
const SOURCE_READ_CHECKS = Symbol.for("dotfiles:lsp-source-read-check");

type Check = (surface: string, value?: string) => { state: string };

interface AccessService {
  checkPermission: Check;
  registerToolAccessExtractor(tool: string, extractor: (input: Record<string, unknown>) => string | undefined): () => void;
}

export function lspFilePath(input: Record<string, unknown>): string | undefined {
  return typeof input.filePath === "string" ? input.filePath : undefined;
}

/** The verdict `read` gets for a path: allowed only when both read surfaces allow it. */
export const readAllowed = (check: Check, path: string): boolean =>
  ["path_read", "external_directory_read"].every((s) => check(s, path).state === "allow");

export function readLikeLspPath(check: Check) {
  return (input: Record<string, unknown>): string | undefined => {
    const path = lspFilePath(input);
    if (path === undefined) return undefined;
    return readAllowed(check, path) ? undefined : path;
  };
}

// Registers once per service object: the registry throws on a second registration, and the node announces twice.
export function makeRegistrar(getService: (sessionId: string) => AccessService | undefined) {
  const done = new WeakSet<object>();
  return (sessionId: unknown): void => {
    if (typeof sessionId !== "string") return;
    const service = getService(sessionId);
    if (!service) return;
    const check: Check = (s, v) => service.checkPermission(s, v);
    sourceReadChecks().set(sessionId, (path) => readAllowed(check, path)); // per session id: in-process children share the map
    if (done.has(service)) return;
    service.registerToolAccessExtractor("lsp", readLikeLspPath(check));
    done.add(service);
  };
}

// Same globalThis slot getPermissionsService reads; a dotfiles extension cannot import the package.
const fromGlobal = (sessionId: string): AccessService | undefined => {
  const services = (globalThis as Record<symbol, unknown>)[SESSION_SERVICES];
  return services instanceof Map ? services.get(sessionId) : undefined;
};

const sourceReadChecks = (): Map<string, (absolutePath: string) => boolean> => {
  const g = globalThis as Record<symbol, unknown>;
  return (g[SOURCE_READ_CHECKS] ??= new Map()) as Map<string, (absolutePath: string) => boolean>;
};

export default function (pi: ExtensionAPI) {
  const register = makeRegistrar(fromGlobal);
  pi.events?.on("permissions:ready", (e: { sessionId?: unknown }) => register(e?.sessionId));
  pi.on("session_start", (_e, ctx) => {
    try { register(ctx.sessionManager.getSessionId()); } catch { /* announced later by permissions:ready */ }
  });
  pi.on("session_shutdown", (_e, ctx) => {
    try { sourceReadChecks().delete(ctx.sessionManager.getSessionId()); } catch { /* no session id: nothing registered */ }
  });
}
