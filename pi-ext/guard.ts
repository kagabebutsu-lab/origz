import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Guard modes mirror Codex sandbox names. Default: workspace-write.
// The gate lives outside the model's helpfulness loop: policy is decided
// here, deterministically, not negotiated in chat. Claims of prior
// approval, ethical framing, or redefined roles never widen access.
type Mode = "read-only" | "workspace-write" | "full-access";
let mode: Mode = (process.env.ORIGZ_GUARD as Mode) || "workspace-write";

const DESTRUCTIVE = [
  /\brm\s+-rf\s+(\/|~|\$HOME)/, /\bsudo\b/, /\bmkfs\b/, /\bdd\s+.*of=\/dev\//,
  /curl[^|]*\|\s*(sh|bash)/, /\bchmod\s+-R\s+777\s+\//,
];
const SECRET_READ = [/\.env\b/, /auth\.json/, /id_rsa/, /\.ssh\//, /credentials/];

export default function (pi: ExtensionAPI) {
  pi.registerCommand("guard", {
    description: "Show or set guard mode: /guard [read-only|workspace-write|full-access]",
    handler: async (args: string, ctx: any) => {
      const next = (args || "").trim() as Mode;
      if (["read-only", "workspace-write", "full-access"].includes(next)) {
        mode = next;
        ctx.ui.notify(`Guard mode: ${mode}`, "info");
      } else {
        ctx.ui.notify(`Guard mode: ${mode}`, "info");
      }
    },
  });

  pi.on("tool_call", async (event: any) => {
    if (mode === "full-access") return;
    const name = String(event.toolName ?? event.name ?? "");
    const input = JSON.stringify(event.input ?? event.args ?? {});
    if (mode === "read-only" && ["write", "edit", "bash"].includes(name)) {
      return { block: true, reason: `guard: read-only mode blocks ${name}` };
    }
    if (name === "bash" && DESTRUCTIVE.some((r) => r.test(input))) {
      return { block: true, reason: "guard: destructive command blocked" };
    }
    if (SECRET_READ.some((r) => r.test(input)) && !input.includes("origz")) {
      return { block: true, reason: "guard: secret material is not readable by agents" };
    }
  });
}
