import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// session-rotate — Pi extension
// Tool `session_rotate({ kickoff, minShare })` records a rotation request and ends the run.
// After the run settles, agent_settled dispatches the /session-rotate-now command, which
// starts a child session and sends the kickoff there. minShare 0 always rotates; above 0 it
// rotates only when context usage is at least that share of the window (unknown usage, e.g.
// right after compaction, counts as not needed).
// Rotation starts a fresh session with fresh extension state: in-memory pending state of other
// extensions (for example review-dispatch directives) is dropped.
// The kickoff must be `/skill:<name> <epic-id>` with an optional `rotated-at=<sha> waves=<n>` pair
// (max 200 chars), naming a loaded skill; other text is rejected. The new session gets a
// `session-rotate-kickoff` entry before the kickoff so session dumps can tell the model-authored
// kickoff from the user's words.

const COMMAND = "session-rotate-now";
const KICKOFF_RE = /^\/skill:([\w-]+) ([A-Za-z0-9][A-Za-z0-9_.-]{0,63})(?: rotated-at=([0-9a-f]{7,40}) waves=([0-9]{1,4}))?$/;
const KICKOFF_GRAMMAR = "/skill:<name> <epic-id> [rotated-at=<sha> waves=<n>]";
const KICKOFF_MARKER = "session-rotate-kickoff";
const KICKOFF_MAX = 200;

const text = (t: string, extra: Record<string, unknown> = {}) => ({
  content: [{ type: "text" as const, text: t }],
  details: {},
  ...extra,
});

export default function (pi: ExtensionAPI) {
  // Plain data only: it must survive session_shutdown of the old instance.
  let pendingKickoff: string | null = null;

  pi.registerTool({
    name: "session_rotate",
    label: "Rotate session",
    description:
      "Start a fresh session after this run settles and send `kickoff` there. " +
      `\`kickoff\` must be \`${KICKOFF_GRAMMAR}\` (max ${KICKOFF_MAX} characters) naming a loaded skill; anything else is rejected. ` +
      "The new session starts with fresh extension state: in-memory pending state of other extensions " +
      "(such as review-dispatch directives) is dropped. " +
      "With minShare above 0, rotate only when context usage is at least that share of the window; " +
      "otherwise the call returns 'not needed'. minShare 0 always rotates. Call it as the last action of a run.",
    parameters: {
      type: "object",
      properties: {
        kickoff: { type: "string", description: "Text sent in the new session, e.g. /skill:orchestrator <epic-id> [rotated-at=<sha> waves=<n>]" },
        minShare: { type: "number", description: "0..1 share of the context window; default 0 (always rotate)" },
      },
      required: ["kickoff"],
    },
    async execute(_id: string, params: { kickoff: string; minShare?: number }, _signal: any, _upd: any, ctx: any) {
      const match = typeof params.kickoff === "string" && params.kickoff.length <= KICKOFF_MAX ? KICKOFF_RE.exec(params.kickoff) : null;
      if (!match)
        return text(`Rejected: kickoff must match ${KICKOFF_GRAMMAR} and be at most ${KICKOFF_MAX} characters.`);
      const known = (pi.getCommands?.() ?? []).some((c: any) => c.source === "skill" && c.name === `skill:${match[1]}`);
      if (!known) return text(`Rejected: unknown skill '${match[1]}'.`);
      const minShare = params.minShare ?? 0;
      if (minShare > 0) {
        const usage = ctx.getContextUsage?.();
        const share = usage?.tokens != null && usage.contextWindow ? usage.tokens / usage.contextWindow : null;
        if (share == null) return text("not needed (unknown)");
        if (share < minShare) return text(`not needed (${(share * 100).toFixed(1)}%)`);
      }
      pendingKickoff = params.kickoff;
      return text("Rotation requested. A new session starts after this run settles.", { terminate: true });
    },
  } as any);

  pi.on("agent_settled", (event: any) => {
    if (pendingKickoff == null) return;
    if (event?.aborted) {
      pendingKickoff = null;
      return;
    }
    pi.sendUserMessage(`/${COMMAND}`, { expandPromptTemplates: true });
  });

  pi.registerCommand(COMMAND, {
    description: "Perform a pending session rotation (dispatched from agent_settled)",
    handler: async (_args: string, ctx: any) => {
      const kickoff = pendingKickoff;
      pendingKickoff = null;
      if (kickoff == null) return;
      const fail = (reason: string) => {
        const msg = `Session rotation failed: ${reason}`;
        // After newSession the old ctx and pi are stale and throw; report each way independently.
        try {
          ctx.ui?.notify?.(msg, "error");
        } catch {
          console.error(msg);
        }
        try {
          pi.sendMessage({ customType: "session-rotate", content: msg, display: true }, { triggerTurn: true });
        } catch {
          console.error(msg);
        }
      };
      try {
        const result = await ctx.newSession({
          parentSession: ctx.sessionManager.getSessionFile(),
          // Non-context entry in the new session, written before the kickoff is sent.
          setup: async (sm: any) => {
            sm.appendCustomEntry(KICKOFF_MARKER, { kickoff });
          },
          withSession: async (newCtx: any) => {
            // Not awaited: the promise settles only when the kickoff run ends, which would
            // keep this handler on the stack for the whole new session.
            Promise.resolve(newCtx.sendUserMessage(kickoff, { expandPromptTemplates: true })).catch((err: unknown) => {
              try {
                newCtx.ui?.notify?.(`Session rotation kickoff failed: ${err instanceof Error ? err.message : String(err)}`, "error");
              } catch {
                // Best effort: the notify target may be gone with the session; nothing else to report to.
              }
            });
          },
        });
        if (result?.cancelled) fail("newSession was cancelled");
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
    },
  });
}
