import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// /account <name>: ask origz to relaunch pi under another account,
// keeping the same shared session. origz's native launch loop reads
// ~/.origz/switch.json after pi exits and reruns with --session <id>.
export default function (pi: ExtensionAPI) {
  pi.registerCommand("account", {
    description: "Switch origz account, continuing this session: /account <name>",
    handler: async (args: string, ctx: any) => {
      const target = (args || "").trim();
      if (!target) {
        ctx.ui.notify(`Current origz account: ${process.env.ORIGZ_ACCOUNT ?? "(unknown)"}`, "info");
        return;
      }
      const home = process.env.ORIGZ_HOME ?? join(homedir(), ".origz");
      mkdirSync(home, { recursive: true });
      let sessionFile: string | undefined;
      try { sessionFile = ctx.sessionManager?.getSessionFile?.(); } catch {}
      writeFileSync(join(home, "switch.json"),
        JSON.stringify({ account: target, sessionFile: sessionFile ?? null }) + "\n");
      ctx.ui.notify(`Switching to account ${target}…`, "info");
      try { ctx.shutdown?.(); } catch {}
    },
  });
}
