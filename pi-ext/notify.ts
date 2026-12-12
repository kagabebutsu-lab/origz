import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";

// Completion notification (Codex parity): osascript / notify-send / BEL.
export default function (pi: ExtensionAPI) {
  pi.on("agent_end", async () => {
    const msg = `origz ${process.env.ORIGZ_ACCOUNT ?? ""} finished`;
    if (process.platform === "darwin") {
      execFile("osascript", ["-e", `display notification "${msg}" with title "origz"`], () => {});
    } else if (process.platform === "linux") {
      execFile("notify-send", ["origz", msg], () => process.stdout.write("\x07"));
    } else {
      process.stdout.write("\x07");
    }
  });
}
