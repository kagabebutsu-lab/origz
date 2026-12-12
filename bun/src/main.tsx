#!/usr/bin/env bun
import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import { App } from "./app";
import { Bridge, ensureBridgeDeps, loadConfig, saveConfig } from "./bridge";
import { loadPool, poolSend, poolStatus, savePool } from "./pool";
import { doctor } from "./doctor";

const args = process.argv.slice(2);

/** Named commands mirroring muse-cli, mapped to gateway routes. */
const COMMAND_METHODS: Record<string, (tail: string[]) => [string, any]> = {
  feed: () => ["feed.list", { limit: 20 }],
  "feed-status": () => ["feed.status", null],
  "feed-react": t => ["feed.unit.reaction", { unit_id: t[0], reaction: t[1] ?? "like" }],
  "feed-prompt": () => ["feed.prompt.get", null],
  goals: () => ["goals.list", null],
  goal: t => ["goals.get", { id: t[0], goal_id: t[0] }],
  ideas: () => ["api.idea-cards.list", null],
  idea: t => ["api.idea-cards.detail", { id: t[0], card_id: t[0] }],
  "idea-exec": t => ["api.idea-cards.execute", { id: t[0], card_id: t[0] }],
  tasks: () => ["tasks.list", null],
  "task-runs": () => ["tasks.runs", null],
  "task-run": t => ["tasks.run", { id: t[0], task_id: t[0] }],
  "task-pause": t => ["tasks.pause", { id: t[0], task_id: t[0] }],
  "task-resume": t => ["tasks.resume", { id: t[0], task_id: t[0] }],
  "task-delete": t => ["tasks.delete", { id: t[0], task_id: t[0] }],
  voices: () => ["voice.catalog", null],
  voice: () => ["voice.active_voice", null],
  mail: () => ["email.threads.list", null],
  "email-thread": t => ["email.threads.get", { id: t[0], thread_id: t[0] }],
  "email-message": t => ["email.messages.get", { id: t[0], message_id: t[0] }],
  peers: () => ["peers.list", null],
  "peers-status": () => ["peers.status", null],
  unread: () => ["chat.unread_count", null],
  seen: t => ["chat.mark_seen", { session_id: t[0] }],
  search: t => ["chat.search", { query: t.join(" ") }],
  "delete-message": t => ["chat.delete_message", { id: t[0], message_id: t[0] }],
  activity: () => ["activity.list", null],
  connectors: () => ["connectors.list", null],
  connector: t => ["connectors.get", { id: t[0], connector_id: t[0] }],
  spaces: () => ["spaces.list", null],
  "space-rename": t => ["spaces.rename", { id: t[0], space_id: t[0], title: t.slice(1).join(" ") }],
  approvals: () => ["egress.approvals", null],
  wake: () => ["sessions.list", null],
};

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
    else if (cmd in COMMAND_METHODS) {
      const [method, body] = COMMAND_METHODS[cmd](tail);
      result = await bridge.call({ cmd: "call", account, method, body });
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
