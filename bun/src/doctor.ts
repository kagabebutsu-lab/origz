import { existsSync } from "node:fs";
import { join } from "node:path";
import { Bridge, ORIGZ_HOME, ensureBridgeDeps, hasLogin, loadConfig } from "./bridge";
import { poolStatus } from "./pool";

interface Check { name: string; ok: boolean; detail: string }

/** Full self-test: everything Kagabe used to have to test by hand. */
export async function doctor(): Promise<number> {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => {
    checks.push({ name, ok, detail });
    console.log(`${ok ? "✓" : "✗"} ${name} — ${detail}`);
  };

  add("bun runtime", true, Bun.version);
  const py = Bun.spawnSync(["python3", "--version"]);
  add("python3", py.exitCode === 0, py.stdout.toString().trim() || "not found");

  try {
    await ensureBridgeDeps(s => console.log(`  ${s}`));
    add("transport deps", true, "curl_cffi, noise, protobuf ready");
  } catch (e: any) {
    add("transport deps", false, e.message);
  }

  const cfg = loadConfig();
  add("accounts", cfg.accounts.length > 0,
    cfg.accounts.map(a => `${a.name} (${a.provider})`).join(", ") || "none");

  const bridge = new Bridge();
  try {
    const candidates = await bridge.call({ cmd: "candidates", account: cfg.default }, 60_000);
    add("browser profiles (muse)", candidates.length > 0,
      candidates.length
        ? candidates.map((c: any) => `${c.browser} · ${c.profile}`).join(" | ")
        : "no muse.ai login in any profile — sign in at muse.ai, then Ctrl+L");
  } catch (e: any) {
    add("browser profiles (muse)", false, e.message);
  }
  try {
    const gemini = await bridge.call({ cmd: "gemini_candidates", account: cfg.default }, 60_000);
    add("browser profiles (gemini)", gemini.length > 0,
      gemini.length
        ? gemini.map((c: any) => `${c.browser} · ${c.profile}`).join(" | ")
        : "no Google session in Brave/Chrome profiles");
  } catch (e: any) {
    add("browser profiles (gemini)", false, e.message);
  }

  for (const account of cfg.accounts) {
    if (account.provider === "muse") {
      if (!hasLogin(account.name)) {
        add(`muse login ${account.name}`, false, "no saved login — Ctrl+L in origz");
        continue;
      }
      try {
        const status = await bridge.call({ cmd: "status", account: account.name }, 60_000);
        add(`muse gateway ${account.name}`, true,
          `vm ${status.vm_id}, ${status.sessions.length} sessions`);
        const threads = await bridge.call({ cmd: "threads", account: account.name }, 60_000);
        add(`muse threads ${account.name}`, true, `${threads.length} side chats`);
        const feed = await bridge.call(
          { cmd: "call", account: account.name, method: "feed.list", body: { limit: 3 } }, 60_000);
        add(`muse feed ${account.name}`, true,
          `${(feed.units ?? feed.data ?? []).length} units`);
      } catch (e: any) {
        add(`muse gateway ${account.name}`, false, e.message);
      }
    }
    if (account.provider === "gemini-browser") {
      const saved = existsSync(join(ORIGZ_HOME, "accounts", account.name, "gemini-cookies.txt"));
      add(`gemini login ${account.name}`, saved,
        saved ? "session saved" : "no saved session — Ctrl+L in origz");
    }
    if (["claude", "gemini", "copilot"].includes(account.provider)) {
      const bin = Bun.spawnSync(["which", account.provider]);
      add(`${account.provider} CLI (${account.name})`, bin.exitCode === 0,
        bin.exitCode === 0 ? bin.stdout.toString().trim() : "not installed");
    }
  }
  bridge.close();

  console.log("\npool:");
  for (const line of poolStatus()) console.log(`  ${line}`);

  const failed = checks.filter(c => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length) {
    console.log("fix these, then rerun: origz doctor");
    return 1;
  }
  console.log("all green — origz is ready");
  return 0;
}
