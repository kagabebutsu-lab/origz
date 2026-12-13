import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Bridge, ORIGZ_HOME, ensureBridgeDeps, hasLogin, loadConfig, loginState } from "./bridge";
import { countItems } from "./panel";
import { poolSend, poolStatus } from "./pool";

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
  add("python3", py.exitCode === 0,
    (py.stdout.toString() || py.stderr.toString()).trim() || "not found");

  try {
    await ensureBridgeDeps(s => console.log(`  ${s}`));
    add("transport deps", true, "curl_cffi, noise, protobuf ready");
  } catch (e: any) {
    add("transport deps", false, e.message);
  }

  const cfg = loadConfig();
  add("accounts", cfg.accounts.length > 0,
    cfg.accounts.map(a => `${a.name} (${a.provider}, ${loginState(a)})`).join(", ") || "none");
  add("default account", cfg.accounts.some(a => a.name === cfg.default),
    cfg.default);

  const bridge = new Bridge();
  const museVms = new Map<string, string>();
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
        : "no Google session in any browser profile");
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
        museVms.set(account.name, status.vm_id);
        add(`muse gateway ${account.name}`, true,
          `vm ${status.vm_id}, ${status.sessions.length} sessions`);
        const threads = await bridge.call({ cmd: "threads", account: account.name }, 60_000);
        add(`muse threads ${account.name}`, true, `${threads.length} side chats`);
        const feed = await bridge.call(
          { cmd: "call", account: account.name, method: "feed.list", body: { limit: 3 } }, 60_000);
        add(`muse feed ${account.name}`, true, `${countItems(feed)} units`);
      } catch (e: any) {
        add(`muse gateway ${account.name}`, false, e.message);
      }
    }
    if (account.provider === "gemini-browser") {
      const saved = existsSync(join(ORIGZ_HOME, "accounts", account.name, "gemini-cookies.txt"));
      if (!saved) {
        add(`gemini login ${account.name}`, false, "no saved session — Ctrl+L in origz");
      } else {
        try {
          const res = await bridge.call(
            { cmd: "gemini_send", account: account.name, text: "Reply with exactly: OK" }, 150_000);
          add(`gemini login ${account.name}`, /ok/i.test(res.reply),
            res.reply.slice(0, 60) + (res.via_browser ? " (via your browser profile)" : res.anonymous ? " (anonymous fallback — session rejected)" : ""));
        } catch (e: any) {
          add(`gemini login ${account.name}`, false, e.message.slice(0, 200));
          // Print the sanitized diagnostic log so one doctor paste is
          // enough to debug an empty-body 400.
          const match = /\(log: ([^)]+)\)/.exec(e.message);
          if (match && existsSync(match[1])) {
            for (const line of readFileSync(match[1], "utf8").split("\n").slice(0, 12))
              console.log(`    ${line}`);
          }
          console.log("    hint: if tokens are present but StreamGenerate still 400s,");
          console.log("    the Chromium session is likely device-bound. Sign in to");
          console.log("    Google in Firefox, then Ctrl+L and pick the Firefox profile.");
        }
      }
    }
    if (["claude", "gemini", "copilot", "codex"].includes(account.provider)) {
      const bin = Bun.spawnSync(["which", account.provider]);
      if (bin.exitCode !== 0) {
        add(`${account.provider} CLI (${account.name})`, false,
          "not installed — install the vendor CLI first");
      } else {
        // Real login probe: a one-word prompt, pinned to this account,
        // ignoring cooldown marks so a fresh login is verified at once.
        try {
          const res = await poolSend(account.provider, "Reply with exactly: OK",
            { pinned: account.name, force: true, timeoutMs: 90_000 });
          add(`${account.provider} login (${account.name})`, /ok/i.test(res.text),
            res.text.slice(0, 60));
        } catch (e: any) {
          add(`${account.provider} login (${account.name})`, false,
            `not logged in or failing: ${e.message.slice(0, 140)} — origz login ${account.name}`);
        }
      }
    }
  }
  bridge.close();

  const vmOwners = new Map<string, string[]>();
  for (const [name, vm] of museVms) vmOwners.set(vm, [...(vmOwners.get(vm) ?? []), name]);
  for (const [vm, owners] of vmOwners) {
    if (owners.length > 1)
      add("duplicate muse accounts", false,
        `${owners.join(", ")} share VM ${vm} — same Muse account in multiple slots`);
  }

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
