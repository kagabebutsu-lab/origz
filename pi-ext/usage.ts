import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// /origz-usage: sum usage/cost recorded in this session, if pi exposes it.
export default function (pi: ExtensionAPI) {
  pi.registerCommand("origz-usage", {
    description: "Show token/cost usage for this session (see also: origz usage)",
    handler: async (_args: string, ctx: any) => {
      let input = 0, output = 0, cost = 0, seen = false;
      try {
        const entries = ctx.sessionManager?.getEntries?.() ?? [];
        for (const e of entries) {
          const u = e?.message?.usage ?? e?.usage;
          if (!u) continue;
          seen = true;
          input += u.input ?? u.inputTokens ?? 0;
          output += u.output ?? u.outputTokens ?? 0;
          cost += u.cost?.total ?? u.cost ?? 0;
        }
      } catch {}
      ctx.ui.notify(seen
        ? `Session usage: in=${input} out=${output} cost=$${cost.toFixed(4)}`
        : "No usage recorded in this session yet. Try: origz usage", "info");
    },
  });
}
