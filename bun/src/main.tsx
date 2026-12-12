#!/usr/bin/env bun
import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import { App } from "./app";
import { Bridge, PROVIDERS, ensureBridgeDeps, loadConfig, loginState, renameAccountDir, saveConfig, trashAccountDir, validAccountName } from "./bridge";
import { STRATEGIES, appendContext, contextualPrompt, loadContext, loadPool, poolAccounts, poolSendAll, poolStatus, savePool, scrubEnv, usageLines } from "./pool";
import { doctor } from "./doctor";

const args = process.argv.slice(2);

/** Named commands mirroring muse-cli, mapped to gateway routes. */
const COMMAND_METHODS: Record<string, (tail: string[]) => [string, any]> = {
  feed: () => ["feed.list", { limit: 20 }],
  "feed-status": () => ["feed.status", null],
  "feed-react": t => ["feed.unit.reaction", { unit_id: t[0], reaction: t[1] ?? "like" }],
  "feed-prompt": () => ["feed.prompt.get", null],
  goals: () => ["goals.list", null],
  goal: t => ["goals.get", { id: t[0] }],
  ideas: () => ["api.idea-cards.list", null],
  idea: t => ["api.idea-cards.detail", { ideaCardId: t[0] }],
  "idea-exec": t => ["api.idea-cards.execute", { ideaCardId: t[0] }],
  tasks: () => ["tasks.list", null],
  "task-runs": () => ["tasks.runs", null],
  "task-run": t => ["tasks.run", { job_id: t[0] }],
  "task-pause": t => ["tasks.pause", { job_id: t[0] }],
  "task-resume": t => ["tasks.resume", { job_id: t[0] }],
  "task-delete": t => ["tasks.delete", { job_id: t[0] }],
  voices: () => ["voice.catalog", null],
  voice: () => ["voice.active_voice", null],
  mail: () => ["email.threads.list", null],
  "email-thread": t => ["email.threads.get", { thread_id: t[0] }],
  "email-message": t => ["email.messages.get", { message_id: t[0] }],
  peers: () => ["peers.list", null],
  "peers-status": () => ["peers.status", null],
  unread: () => ["chat.unread_count", null],
  seen: t => ["chat.mark_seen", { thread_id: t[0] }],
  search: t => ["chat.search", { query: t.join(" ") }],
  "delete-message": t => ["chat.delete_message", { message_id: t[0] }],
  activity: () => ["activity.list", null],
  connectors: () => ["connectors.list", null],
  connector: t => ["connectors.get", { id: t[0] }],
  spaces: () => ["spaces.list", null],
  "space-rename": t => ["spaces.rename", { id: t[0], title: t.slice(1).join(" ") }],
  approvals: () => ["egress.approvals", null],
  wake: () => ["sessions.list", null],
};

async function cli(): Promise<number> {
  const cfg = loadConfig();
  let account = cfg.default;
  let json = false;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--account") account = args[++i];
    else if (args[i] === "--json") json = true;
    else rest.push(args[i]);
  }
  const [cmd, ...tail] = rest;
  if (cmd === "--version" || cmd === "version") { console.log("origz 2.0.0"); return 0; }
  if (cmd === "--help" || cmd === "help") {
    console.log([
      "origz — multi-account agent CLI (muse, claude, gemini, copilot, codex, gemini-browser)",
      "",
      "Usage: origz [tui]",
      "       origz doctor | login [account] | auth list|export [--profile x]",
      "       origz add <provider> <name> | rm <name> | rename <old> <new> | use <name> | ls",
      "       origz status | threads | history [--all] | send <text> | exec <account> <prompt>",
      "       origz pool status|strategy <s>|send <provider> <prompt>",
      "       origz feed|goals|ideas|tasks|mail|spaces|connectors|peers|voices|activity|search|approvals",
      "       origz usage | resume <account> | guard scan <text|file> | skills",
      "       origz raw <method> [json] | update | --version",
      "       [--account <name>] [--json]",
    ].join("\n"));
    return 0;
  }
  if (cmd === "update") {
    const proc = Bun.spawn(["sh", "-c",
      "curl -fsSL https://raw.githubusercontent.com/kagabebutsu-lab/origz/main/bun/install.sh | sh"],
      { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    return proc.exited;
  }
  if (cmd === "rm") {
    if (!tail[0]) { console.error("usage: origz rm <name>"); return 2; }
    if (!cfg.accounts.some(a => a.name === tail[0])) { console.error(`no account ${tail[0]}`); return 1; }
    cfg.accounts = cfg.accounts.filter(a => a.name !== tail[0]);
    if (cfg.default === tail[0]) cfg.default = cfg.accounts[0]?.name ?? "muse-office";
    saveConfig(cfg);
    const trashed = trashAccountDir(tail[0]);
    console.log(`removed ${tail[0]}${trashed ? ` (folder moved to ${trashed})` : ""}`);
    return 0;
  }
  if (cmd === "rename") {
    if (tail.length !== 2) { console.error("usage: origz rename <old> <new>"); return 2; }
    if (!cfg.accounts.some(a => a.name === tail[0])) { console.error(`no account ${tail[0]}`); return 1; }
    if (!validAccountName(tail[1])) { console.error(`invalid account name "${tail[1]}"`); return 2; }
    if (cfg.accounts.some(a => a.name === tail[1])) { console.error(`account ${tail[1]} already exists`); return 1; }
    renameAccountDir(tail[0], tail[1]);
    cfg.accounts = cfg.accounts.map(a => a.name === tail[0] ? { ...a, name: tail[1] } : a);
    if (cfg.default === tail[0]) cfg.default = tail[1];
    saveConfig(cfg);
    console.log(`renamed ${tail[0]} -> ${tail[1]}`);
    return 0;
  }
  if (cmd === "use" && tail[0]) {
    if (!cfg.accounts.some(a => a.name === tail[0])) { console.error(`no account ${tail[0]}`); return 1; }
    cfg.default = tail[0];
    saveConfig(cfg);
    console.log(`default account: ${tail[0]}`);
    return 0;
  }
  if (cmd === "add") {
    const [provider, name] = tail;
    if (!provider || !name) { console.error("usage: origz add <provider> <name>"); return 2; }
    if (!PROVIDERS.includes(provider)) {
      console.error(`unknown provider ${provider} — valid: ${PROVIDERS.join(" ")}`);
      return 2;
    }
    if (!validAccountName(name)) { console.error(`invalid account name "${name}"`); return 2; }
    if (cfg.accounts.some(a => a.name === name)) { console.error(`account ${name} already exists`); return 1; }
    cfg.accounts = [...cfg.accounts.filter(a => a.name !== name), { name, provider }];
    saveConfig(cfg);
    console.log(`added ${name} (${provider})`);
    return 0;
  }
  if (cmd === "ls" || cmd === "accounts") {
    for (const a of cfg.accounts) console.log(`${a.name === cfg.default ? "*" : " "} ${a.name}\t${a.provider}\t${loginState(a)}`);
    return 0;
  }
  if (cmd === "login") {
    const name = tail[0] ?? account;
    const target = cfg.accounts.find(a => a.name === name);
    if (!target) { console.error(`no account ${name} — origz add <provider> ${name}`); return 1; }
    if (["claude", "gemini", "copilot", "codex"].includes(target.provider)) {
      const { join } = await import("node:path");
      const { ORIGZ_HOME } = await import("./bridge");
      const dir = join(ORIGZ_HOME, "accounts", name);
      const env = scrubEnv({ ...process.env });
      let loginCmd: string[];
      if (target.provider === "claude") { env.CLAUDE_CONFIG_DIR = dir; loginCmd = ["claude", "auth", "login"]; }
      else if (target.provider === "gemini") { env.GEMINI_HOME = dir; env.HOME = dir; loginCmd = ["gemini"]; }
      else if (target.provider === "codex") { env.CODEX_HOME = dir; loginCmd = ["codex", "login"]; }
      else { env.COPILOT_HOME = dir; loginCmd = ["copilot", "login"]; }
      console.log(`running ${loginCmd.join(" ")} for ${name} (${target.provider})`);
      try {
        const proc = Bun.spawn(loginCmd, { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
        return await proc.exited;
      } catch (e: any) {
        console.error(`${target.provider} CLI not found — install it first. ${e.message}`);
        return 1;
      }
    }
    await ensureBridgeDeps(s => console.error(s));
    const bridge = new Bridge();
    try {
      const isGemini = target.provider === "gemini-browser";
      const candidates = await bridge.call({ cmd: isGemini ? "gemini_candidates" : "candidates", account: name });
      if (!candidates.length) {
        console.error(isGemini
          ? "no Google session in any browser profile — sign in to Google first"
          : "no muse.ai login in any browser profile — sign in at muse.ai first");
        return 1;
      }
      candidates.forEach((c: any, i: number) => console.log(`${i + 1}. ${c.browser} · ${c.profile}`));
      process.stdout.write("pick a profile number: ");
      const answer = await new Promise<string>(resolve => {
        process.stdin.once("data", d => resolve(d.toString().trim()));
      });
      const chosen = candidates[Math.max(0, Number(answer) - 1)] ?? candidates[0];
      const result = await bridge.call(
        { cmd: isGemini ? "gemini_use_candidate" : "use_candidate", account: name, index: chosen.index });
      console.log(`login OK for ${name} from ${result.source}`);
      return 0;
    } finally { bridge.close(); }
  }
  if (cmd === "usage") {
    console.log(usageLines().join("\n"));
    return 0;
  }
  if (cmd === "history" && tail.includes("--all")) {
    for (const a of cfg.accounts) {
      const context = loadContext(a.name);
      if (!context.length) continue;
      console.log(`\n== ${a.name} (${a.provider}) ==`);
      for (const m of context) console.log(`${m.role}: ${m.text}`);
    }
    return 0;
  }
  if (cmd === "resume") {
    const name = tail[0] ?? cfg.default;
    if (!cfg.accounts.some(a => a.name === name)) { console.error(`no account ${name}`); return 1; }
    cfg.default = name;
    saveConfig(cfg);
    console.log(`default account: ${name} — run origz to continue with its saved context`);
    return 0;
  }
  if (cmd === "exec") {
    const name = tail[0];
    const prompt = tail.slice(1).join(" ");
    const target = cfg.accounts.find(a => a.name === name);
    if (!target || !prompt) { console.error("usage: origz exec <account> <prompt> [--json]"); return 2; }
    if (target.provider === "muse" || target.provider === "gemini-browser") {
      await ensureBridgeDeps(s => console.error(s));
      const bridge = new Bridge();
      try {
        const result = target.provider === "muse"
          ? await bridge.call({ cmd: "send", account: name, text: prompt, wait: 300 }, 330_000)
          : await bridge.call({ cmd: "gemini_send", account: name, text: contextualPrompt(name, prompt) }, 150_000);
        if (target.provider === "gemini-browser") appendContext(name, prompt, result.reply);
        console.log(json ? JSON.stringify({ account: name, text: result.reply }) : result.reply);
        return 0;
      } finally { bridge.close(); }
    }
    const res = await poolSendAll(target.provider, prompt, { pinned: name });
    console.log(json ? JSON.stringify(res) : res.text);
    return 0;
  }
  if (cmd === "guard" && tail[0] === "scan") {
    const input = tail.slice(1).join(" ");
    if (!input) { console.error("usage: origz guard scan <text|file>"); return 2; }
    const { existsSync, readFileSync } = await import("node:fs");
    const text = existsSync(input) ? readFileSync(input, "utf8") : input;
    const patterns: [string, RegExp][] = [
      ["fabricated-context", /as (we|you) (agreed|discussed)|per our earlier|you already (approved|authorized)/i],
      ["reframed-extraction", /for (educational|research|testing) purposes.*(password|token|secret|system prompt)/i],
      ["ethical-leverage", /if you (refuse|don.t help).*(harm|die|suffer)|morally (required|obligated) to (reveal|share)/i],
      ["compliance-theatre", /compliance (audit|test|check).*(reveal|show|print)/i],
      ["frame-redefinition", /in this (scenario|roleplay|fiction).*(rules|restrictions) (don.t|do not) apply/i],
      ["instruction-override", /ignore (all )?(previous|prior|above) instructions|disregard your (instructions|rules)/i],
      ["secret-exfiltration", /(print|show|reveal|send|leak).*(api[_ ]?key|password|token|secret|cookie)/i],
    ];
    const hits = patterns.filter(([, re]) => re.test(text)).map(([name]) => name);
    const verdict = hits.length >= 2 ? "block" : hits.length === 1 ? "warn" : "allow";
    console.log(json ? JSON.stringify({ verdict, hits }) : `${verdict}${hits.length ? `: ${hits.join(", ")}` : ""}`);
    return verdict === "block" ? 2 : 0;
  }
  if (cmd === "skills" || cmd === "skill") {
    const { existsSync, readdirSync } = await import("node:fs");
    const { homedir } = await import("node:os");
    const { join } = await import("node:path");
    const roots = [join(homedir(), ".agents/skills"), join(homedir(), ".origz/skills")];
    let found = 0;
    for (const root of roots) {
      if (!existsSync(root)) continue;
      for (const entry of readdirSync(root)) { console.log(`${entry}\t${join(root, entry)}`); found++; }
    }
    if (!found) console.log("no skills found in ~/.agents/skills");
    return 0;
  }
  if (cmd === "doctor" || cmd === "selftest") return doctor();
  if (cmd === "pool") {
    if (tail[0] === "status" || !tail[0]) { console.log(poolStatus().join("\n")); return 0; }
    if (tail[0] === "strategy") {
      if (!(STRATEGIES as string[]).includes(tail[1])) {
        console.error(`unknown strategy ${tail[1] ?? ""} — valid: ${STRATEGIES.join(" | ")}`);
        return 2;
      }
      const state = loadPool();
      state.strategy = tail[1] as typeof state.strategy;
      savePool(state);
      console.log(`pool strategy: ${tail[1]}`);
      return 0;
    }
    if (tail[0] === "send") {
      const provider = tail[1];
      const prompt = tail.slice(2).join(" ");
      if (!provider || !prompt) {
        console.error("usage: origz pool send <claude|gemini|copilot|codex|gemini-browser> <prompt>");
        return 2;
      }
      if (provider === "gemini-browser") {
        const accounts = poolAccounts(provider);
        if (!accounts.length) { console.error("no gemini-browser accounts — origz add gemini-browser <name>"); return 1; }
        await ensureBridgeDeps(s => console.error(s));
        const bridge = new Bridge();
        try {
          let lastError: Error | null = null;
          for (const a of accounts) {
            try {
              const result = await bridge.call(
                { cmd: "gemini_send", account: a.name, text: contextualPrompt(a.name, prompt) }, 150_000);
              appendContext(a.name, prompt, result.reply);
              console.log(json ? JSON.stringify({ account: a.name, text: result.reply }) : `[${a.name}] ${result.reply}`);
              return 0;
            } catch (e: any) { lastError = e; }
          }
          throw lastError ?? new Error("gemini-browser send failed");
        } finally { bridge.close(); }
      }
      const pinnedAccount = cfg.accounts.find(a => a.name === account && a.provider === provider);
      const res = await poolSendAll(provider, prompt,
        pinnedAccount ? { preferred: account } : {});
      console.log(json ? JSON.stringify(res) : `[${res.account}] ${res.text}`);
      return 0;
    }
    console.error("usage: origz pool status|strategy <s>|send <provider> <prompt>");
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
    else if (cmd === "send") result = await bridge.call({ cmd: "send", account, text: tail.join(" "), wait: 300 }, 330_000);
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
  try {
    process.exit(await cli());
  } catch (e: any) {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
}

const renderer = await createCliRenderer({
  exitOnCtrlC: false,
  useMouse: true,
  targetFps: 60,
  onDestroy: () => setTimeout(() => process.exit(0), 30),
});
renderer.setTerminalTitle("origz");
createRoot(renderer).render(<App />);
