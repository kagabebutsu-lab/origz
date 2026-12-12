#!/usr/bin/env bun
import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import { App } from "./app";
import { Bridge, ensureBridgeDeps, loadConfig, saveConfig } from "./bridge";
import { loadPool, poolSend, poolStatus, savePool } from "./pool";
import { doctor } from "./doctor";

const args = process.argv.slice(2);

async function cli(): Promise<number> {
  const cfg = loadConfig();
  let account = cfg.default;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--account") account = args[++i];
    else rest.push(args[i]);
  }
  const [cmd, ...tail] = rest;
  if (cmd === "add") {
    const [provider, name] = tail;
    if (!provider || !name) { console.error("usage: origz add <provider> <name>"); return 2; }
    cfg.accounts = [...cfg.accounts.filter(a => a.name !== name), { name, provider }];
    saveConfig(cfg);
    console.log(`added ${name} (${provider})`);
    return 0;
  }
  if (cmd === "ls" || cmd === "accounts") {
    for (const a of cfg.accounts) console.log(`${a.name === cfg.default ? "*" : " "} ${a.name}\t${a.provider}`);
    return 0;
  }
  if (cmd === "doctor" || cmd === "selftest") return doctor();
  if (cmd === "pool") {
    if (tail[0] === "status" || !tail[0]) { console.log(poolStatus().join("\n")); return 0; }
    if (tail[0] === "strategy") {
      const state = loadPool();
      state.strategy = tail[1] as typeof state.strategy;
      savePool(state);
      console.log(`pool strategy: ${tail[1]}`);
      return 0;
    }
    if (tail[0] === "send") {
      const res = await poolSend(tail[1], tail.slice(2).join(" "));
      console.log(`[${res.account}] ${res.text}`);
      return 0;
    }
    console.error("usage: origz pool status|strategy <s>|send <claude|gemini|copilot> <prompt>");
    return 2;
  }
  await ensureBridgeDeps(s => console.error(s));
  const bridge = new Bridge();
  try {
    let result: any;
    if (cmd === "auth" && tail[0] === "list") {
      result = await bridge.call({ cmd: "candidates", account });
      for (const c of result) console.log(`${c.index + 1}. ${c.browser} · ${c.profile}`);
      if (!result.length) console.log("no muse.ai login in any browser profile");
      return 0;
    }
    if (cmd === "auth" && tail[0] === "export") {
      const profileIdx = tail.indexOf("--profile");
      const candidates = await bridge.call({ cmd: "candidates", account });
      if (!candidates.length) { console.error("no muse.ai login found; log in at muse.ai first"); return 1; }
      const chosen = profileIdx >= 0
        ? candidates.find((c: any) => c.profile.toLowerCase().includes(tail[profileIdx + 1].toLowerCase()))
        : candidates[0];
      if (!chosen) { console.error("profile not found; run: origz auth list"); return 1; }
      result = await bridge.call({ cmd: "use_candidate", account, index: chosen.index });
      console.log(`login OK from ${result.source} — vm ${result.vm_id}, ${result.sessions} sessions`);
      return 0;
    }
    if (cmd === "status") result = await bridge.call({ cmd: "status", account });
    else if (cmd === "threads") result = await bridge.call({ cmd: "threads", account });
    else if (cmd === "history") result = await bridge.call({ cmd: "history", account, limit: 20 });
    else if (cmd === "send") result = await bridge.call({ cmd: "send", account, text: tail.join(" "), wait: 300 });
    else if (cmd === "raw") result = await bridge.call({ cmd: "call", account, method: tail[0], body: tail[1] ? JSON.parse(tail[1]) : null });
    else if (["feed", "goals", "ideas", "tasks", "mail", "spaces"].includes(cmd)) {
      const methods: Record<string, string> = {
        feed: "feed.list", goals: "goals.list", ideas: "api.idea-cards.list",
        tasks: "tasks.list", mail: "email.threads.list", spaces: "spaces.list",
      };
      result = await bridge.call({ cmd: "call", account, method: methods[cmd], body: cmd === "feed" ? { limit: 20 } : null });
    } else {
      console.error("usage: origz [tui] | auth list|export [--profile x] | status | threads | history | send <text> | feed|goals|ideas|tasks|mail|spaces | raw <method> [json] | add <provider> <name> | ls   [--account <name>]");
      return 2;
    }
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } finally {
    bridge.close();
  }
}

if (args.length && args[0] !== "tui") {
  process.exit(await cli());
}

const renderer = await createCliRenderer({
  exitOnCtrlC: false,
  useMouse: true,
  targetFps: 60,
  onDestroy: () => setTimeout(() => process.exit(0), 30),
});
renderer.setTerminalTitle("origz");
createRoot(renderer).render(<App />);
