// statusline — single-line footer consolidating all status info
// Replaces @narumitw/pi-statusline with a simple, theme-aware one-liner.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";

// An extension status is shown only when it changes the user's next action or
// reports a problem; everything else (lsp, effort, cache stats, optimizer...) stays hidden.
//
// Not shown, by package source:
//  - pi-mcp-adapter `mcp-auth`: only ever "Authenticating <server>..." while an
//    OAuth flow runs (failures go to notify), so no value separates problem from normal.
// Shown: @gotgenes/pi-permission-system (key "pi-permission-system") sets "auto-approve"
// only while an auto-approval scope is active and clears it otherwise, so a set value
// means permission prompts are being bypassed.
const ALWAYS_SHOWN = new Set(["review", "preflight", "pi-permission-system"]);
// @quintinshaw/pi-dynamic-workflows sets "wf:<run id or name>" while a workflow runs.
const WORKFLOW_KEY = /^wf:/;

export function shouldShow(key: string, value: string | undefined): boolean {
  if (!value?.replace(/\x1b\[[0-9;]*m/g, "").trim()) return false;
  return ALWAYS_SHOWN.has(key) || WORKFLOW_KEY.test(key);
}

export default function (pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    // Loaded lazily so shouldShow is importable by node tests without pi runtime deps.
    const { visibleWidth, truncateToWidth } = await import("@earendil-works/pi-tui");

    ctx.ui.setFooter((tui, theme, footerData) => {
      let requestRender: (() => void) | undefined = () => tui.requestRender();
      const branchUnsub = footerData.onBranchChange(() => requestRender?.());

      // Re-render periodically for time/context updates
      const timer = setInterval(() => requestRender?.(), 30_000);

      return {
        dispose() {
          branchUnsub();
          clearInterval(timer);
          requestRender = undefined;
        },
        invalidate() {},
        render(width: number): string[] {
          const segments: string[] = [];

          const statuses = footerData.getExtensionStatuses();

          // Model + thinking level (collapsed: model:effort)
          const model = ctx.model;
          if (model) {
            const id = (model as any).modelId ?? (model as any).id ?? String(model);
            const short = id
              .replace(/^anthropic\//, "")
              .replace(/^openai\//, "")
              .replace(/-\d{8}$/, "");
            const thinking = ctx.thinkingLevel;
            if (thinking && thinking !== "off") {
              const thinkingColors: Record<string, string> = {
                minimal: "thinkingMinimal",
                low: "thinkingLow",
                medium: "thinkingMedium",
                high: "thinkingHigh",
                xhigh: "thinkingXhigh",
                max: "thinkingMax",
              };
              const tColor = thinkingColors[thinking] ?? "muted";
              segments.push(theme.fg("accent", short) + theme.fg("dim", ":") + theme.fg(tColor as any, thinking));
            } else {
              segments.push(theme.fg("accent", short));
            }
          }

          // Directory + branch
          const dir = basename(ctx.cwd);
          const branch = footerData.getGitBranch();
          if (branch) {
            segments.push(theme.fg("text", `${dir}`) + theme.fg("muted", `:${branch}`));
          } else {
            segments.push(theme.fg("text", dir));
          }

          // Context usage
          const usage = ctx.getContextUsage?.();
          if (usage) {
            const toK = (n: number) => n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
            const used = usage.percent != null
              ? toK(Math.round(usage.contextWindow * usage.percent / 100))
              : "?";
            const window = toK(usage.contextWindow);
            const color = (usage.percent ?? 0) >= 90 ? "error"
              : (usage.percent ?? 0) >= 70 ? "warning"
              : "muted";
            segments.push(theme.fg(color as any, `ctx ${used}/${window}`));
          }

          // Extension statuses on the allowlist — inline them
          for (const [key, value] of statuses) {
            if (!shouldShow(key, value)) continue;
            const clean = value.replace(/\x1b\[[0-9;]*m/g, "").trim();
            if (clean) {
              segments.push(theme.fg("dim", clean));
            }
          }

          // Time
          const now = new Date();
          const time = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
          segments.push(theme.fg("muted", time));

          const line = segments.join(theme.fg("dim", "  ·  "));

          // Truncate if wider than terminal
          if (visibleWidth(line) > width) {
            // Just render what fits — segments are priority-ordered
            let built = "";
            let builtLen = 0;
            for (let i = 0; i < segments.length; i++) {
              const sep = i > 0 ? theme.fg("dim", "  ·  ") : "";
              const sepLen = i > 0 ? 5 : 0;
              const segWidth = visibleWidth(segments[i]);
              if (builtLen + sepLen + segWidth > width) break;
              built += sep + segments[i];
              builtLen += sepLen + segWidth;
            }
            return [truncateToWidth(built, width)];
          }

          return [line];
        },
      };
    });
  });
}
