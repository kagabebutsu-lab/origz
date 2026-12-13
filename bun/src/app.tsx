import { TextAttributes } from "@opentui/core";
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bridge, PROVIDERS, addAccount, ensureBridgeDeps, hasLogin, loadConfig, loginState, renameAccount, renameAccountDir, saveConfig, trashAccountDir, type Config } from "./bridge";
import { POOL_PROVIDERS, STRATEGIES, appendContext, bar, contextualPrompt, loadContext, loadPool, poolAccounts, poolSendAll, poolStatus, savePool, scrubEnv, usageLines, usagePercent } from "./pool";
import { summarize, type PanelItem } from "./panel";
import { executeTool, parseToolCall, toolInstructions, workspaceContext } from "./workspace";
import { Markdown } from "./markdown";

const DARK = {
  bg: "#0b0e14", panel: "#11151f", border: "#232a3a", text: "#e6e9f0",
  muted: "#8b93a7", accent: "#7dd3fc", green: "#4ade80", yellow: "#facc15",
  red: "#f87171", violet: "#c4b5fd",
};
const LIGHT = {
  bg: "#f4f6fa", panel: "#ffffff", border: "#cbd5e1", text: "#1f2430",
  muted: "#5b6474", accent: "#0369a1", green: "#15803d", yellow: "#a16207",
  red: "#b91c1c", violet: "#6d28d9",
};
const MUSE_VIEWS = ["Chat", "Feed", "Goals", "Ideas", "Tasks", "Mail", "Files", "Spaces", "Connectors"] as const;
const POOL_VIEWS = ["Chat", "Pool", "Usage", "Accounts"] as const;
type View = string;
const PANEL_METHOD: Record<string, [string, any]> = {
  Feed: ["feed.list", { limit: 20 }], Goals: ["goals.list", null],
  Ideas: ["api.idea-cards.list", null], Tasks: ["tasks.list", null],
  Mail: ["email.threads.list", null],
  Spaces: ["spaces.list", null],
  Connectors: ["connectors.list", null],
  Approvals: ["egress.approvals", null],
};

interface Msg { role: string; text: string }
interface Thread { id: string; title: string; pinned: boolean }
interface Candidate { index: number; browser: string; profile: string; expiry_ms: number }

const PALETTE_COMMANDS = [
  "/login", "/add muse ", "/add claude ", "/add gemini ", "/add copilot ",
  "/add codex ", "/add gemini-browser ", "/account ", "/default ", "/remove ", "/rename ",
  "/new", "/main", "/threads", "/search ", "/export", "/approvals",
  "/pool", "/pin", "/theme", "/feed", "/goals", "/ideas", "/tasks",
  "/mail", "/files", "/spaces", "/connectors", "/clear", "/help",
];

export function App() {
  const renderer = useRenderer();
  const { width, height } = useTerminalDimensions();
  const [cfg, setCfg] = useState<Config>(() => loadConfig());
  const [account, setAccount] = useState(cfg.default);
  const [view, setView] = useState<View>("Chat");
  const [accountPicker, setAccountPicker] = useState(false);
  const [accountSel, setAccountSel] = useState(0);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [form, setForm] = useState<{
    mode: "add" | "rename"; provider: string; name: string;
    original?: string; error?: string;
  } | null>(null);
  const [partial, setPartial] = useState("");
  const [msgs, setMsgs] = useState<Msg[]>(() => {
    const initial = cfg.accounts.find(a => a.name === cfg.default);
    if (!initial) return [{ role: "origz", text: "No accounts yet. Ctrl+A then a to add one, Ctrl+L to log in." }];
    if (initial.provider !== "muse") {
      const context = loadContext(initial.name);
      if (context.length) return context.map(m => ({ role: m.role, text: m.text }));
      return [{ role: "origz", text: `${initial.name} (${initial.provider}) — ${loginState(initial)}. Ctrl+L to log in, or type a prompt.` }];
    }
    return [{ role: "origz", text: hasLogin(initial.name)
      ? "Ready. Type a prompt, Enter to send. Tab: chats · Ctrl+A: accounts · Ctrl+L: login · Alt+1..9: panels · F1: help"
      : "Not logged in. Press Ctrl+L and pick a browser profile signed in to muse.ai." }];
  });
  const [input, setInput] = useState("");
  const [status, setStatus] = useState("starting…");
  const [busy, setBusy] = useState<string | null>(null);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [activeThread, setActiveThread] = useState<string | null>(null);
  const [sidebarFocus, setSidebarFocus] = useState(false);
  const [threadSel, setThreadSel] = useState(0);
  const [panelLines, setPanelLines] = useState<PanelItem[]>([]);
  const [panelSel, setPanelSel] = useState(0);
  const [answered, setAnswered] = useState<Set<string>>(new Set());
  const [progressSteps, setProgressSteps] = useState<string[]>([]);
  const [palette, setPalette] = useState(false);
  const [paletteSel, setPaletteSel] = useState(0);
  const [paletteFilter, setPaletteFilter] = useState("");
  const [helpScroll, setHelpScroll] = useState(0);
  const [confirmAction, setConfirmAction] = useState<string | null>(null);
  const [pinned, setPinned] = useState(false);
  const [light, setLight] = useState(process.env.ORIGZ_THEME === "light");
  const T = light ? LIGHT : DARK;
  const abortRef = useRef<AbortController | null>(null);
  const [picker, setPicker] = useState<Candidate[] | null>(null);
  const [pickerSel, setPickerSel] = useState(0);
  const [help, setHelp] = useState(false);
  const bridgeRef = useRef<Bridge | null>(null);
  const taRef = useRef<any>(null);
  const busySince = useRef(0);
  const [, setTick] = useState(0);

  const bridge = useCallback(async () => {
    if (!bridgeRef.current) {
      await ensureBridgeDeps(setStatus);
      bridgeRef.current = new Bridge();
      bridgeRef.current.onProgress = step =>
        setProgressSteps(prev => prev[prev.length - 1] === step ? prev : [...prev.slice(-5), step]);
      bridgeRef.current.onPartial = text => setPartial(text);
    }
    return bridgeRef.current;
  }, []);

  const run = useCallback(async (label: string, fn: (b: Bridge) => Promise<void>) => {
    setBusy(label); busySince.current = Date.now(); setProgressSteps([label]);
    try { await fn(await bridge()); }
    catch (e: any) {
      if (e.message === "cancelled") setStatus("cancelled");
      else { setStatus(`error: ${e.message}`); setMsgs(m => [...m, { role: "origz", text: `error: ${e.message}` }]); }
    }
    finally { setBusy(null); }
  }, [bridge]);

  const loadThreads = useCallback(() => run("loading chats", async b => {
    setThreads(await b.call({ cmd: "threads", account }));
    setStatus("chats loaded");
  }), [account, run]);

  const providerOf = useCallback((name: string) =>
    cfg.accounts.find(a => a.name === name)?.provider ?? "muse", [cfg]);
  const viewsFor = useCallback((name: string): readonly string[] =>
    providerOf(name) === "muse" ? MUSE_VIEWS : POOL_VIEWS, [providerOf]);

  const openPanel = useCallback((v: View) => {
    setView(v);
    if (v === "Chat") return;
    if (v === "Pool") { setPanelLines(poolStatus().map(line => ({ title: line, meta: "", body: "" }))); return; }
    if (v === "Usage") { setPanelLines(usageLines().map(line => ({ title: line, meta: "", body: "" }))); return; }
    if (v === "Accounts") {
      setPanelLines(cfg.accounts.map(a => {
        const pct = usagePercent(a.provider, a.name);
        return {
          title: `${a.name === account ? "●" : "○"} ${a.name}`,
          meta: a.provider,
          body: `${bar(pct)} ${pct}% of ${a.provider} pool sends · ${loginState(a)}`,
        };
      }));
      return;
    }
    if (v === "Files") {
      run("loading files", async b => {
        const res = await b.call({ cmd: "call", account, method: "fs.list", body: { path: "workspace/your_files" } });
        setPanelLines(summarize(res));
      });
      return;
    }
    run(`loading ${v}`, async b => {
      const [method, body] = PANEL_METHOD[v];
      setPanelLines(summarize(await b.call({ cmd: "call", account, method, body })));
      setStatus(v);
    });
  }, [account, run]);

  const switchAccount = useCallback((name: string, config: Config = cfg) => {
    const target = config.accounts.find(a => a.name === name);
    if (!target) { setStatus(`no account ${name}`); return; }
    setAccount(name);
    setActiveThread(null);
    setThreads([]);
    setView("Chat");
    setSidebarFocus(false);
    setConfirmAction(null);
    if (target.provider === "muse") {
      if (hasLogin(name)) {
        run(`loading ${name}`, async b => {
          const lines: Msg[] = await b.call({ cmd: "history", account: name, thread: null, limit: 30 });
          setMsgs(lines.length ? lines : [{ role: "origz", text: `Switched to ${name}. Type a prompt.` }]);
          setThreads(await b.call({ cmd: "threads", account: name }));
          setStatus(`switched to ${name} (muse)`);
        });
      } else {
        setMsgs([{ role: "origz", text: `Switched to ${name}. Not logged in — Ctrl+L and pick a browser profile signed in to muse.ai.` }]);
        setStatus(`switched to ${name} — Ctrl+L to log in`);
      }
    } else {
      const context = loadContext(name);
      setMsgs(context.length
        ? context.map(m => ({ role: m.role, text: m.text }))
        : [{ role: "origz", text: `Switched to ${name} (${target.provider}). ${loginState(target)} — Ctrl+L to log in, or type a prompt.` }]);
      setStatus(`switched to ${name} (${target.provider})`);
    }
  }, [cfg, run]);

  const vendorLogin = useCallback(async (provider: string, name: string = account) => {
    const { join } = await import("node:path");
    const { ORIGZ_HOME } = await import("./bridge");
    const dir = join(ORIGZ_HOME, "accounts", name);
    const env = scrubEnv({ ...process.env });
    let cmd: string[];
    if (provider === "claude") { env.CLAUDE_CONFIG_DIR = dir; cmd = ["claude", "auth", "login"]; }
    else if (provider === "gemini") { env.GEMINI_HOME = dir; env.HOME = dir; cmd = ["gemini"]; }
    else if (provider === "codex") { env.CODEX_HOME = dir; cmd = ["codex", "login"]; }
    else { env.COPILOT_HOME = dir; cmd = ["copilot", "login"]; }
    setStatus(`running ${cmd.join(" ")} — complete login, then exit that CLI`);
    await renderer.suspend();
    try {
      const proc = Bun.spawn(cmd, { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
      await proc.exited;
    } catch (e: any) {
      console.error(`${provider} CLI not found? Install it first. ${e.message}`);
    }
    await renderer.resume();
    setStatus(`${provider} login finished for ${name} — send a chat to verify`);
  }, [account, renderer]);

  const login = useCallback((name: string = account) => {
    const provider = cfg.accounts.find(a => a.name === name)?.provider ?? "muse";
    if (["claude", "gemini", "copilot", "codex"].includes(provider)) {
      void vendorLogin(provider, name);
      return;
    }
    return run("scanning browser profiles", async b => {
    const isGemini = provider === "gemini-browser";
    const candidates: Candidate[] = await b.call(
      { cmd: isGemini ? "gemini_candidates" : "candidates", account: name });
    if (!candidates.length) {
      setMsgs(m => [...m, { role: "origz", text: isGemini
        ? "No Google session in any browser profile. Sign in to Google in Firefox/Chrome/Brave/Arc/Edge first, then Ctrl+L again."
        : "No muse.ai login in any browser profile. Sign in at muse.ai first (Firefox/Chrome/Brave/Arc/Edge), then Ctrl+L again." }]);
      setStatus("no browser login found");
      return;
    }
    setPicker(candidates); setPickerSel(0);
    setStatus(`${candidates.length} profiles found — pick one`);
  });
  }, [account, cfg, run, vendorLogin]);

  const useCandidate = useCallback((c: Candidate) => {
    setPicker(null);
    run(`login from ${c.browser} · ${c.profile}`, async b => {
      const isGemini = cfg.accounts.find(a => a.name === account)?.provider === "gemini-browser";
      const res = await b.call(
        { cmd: isGemini ? "gemini_use_candidate" : "use_candidate", account, index: c.index });
      if (isGemini) {
        setMsgs(m => [...m, { role: "origz", text: `Gemini login OK from ${res.source}. Chat ready.` }]);
        setStatus("login OK");
        return;
      }
      setMsgs(m => [...m, { role: "origz", text: `Login OK from ${res.source} — vm ${res.vm_id}, ${res.sessions} sessions. Chat ready.` }]);
      setStatus("login OK");
      for (const other of cfg.accounts) {
        if (other.name === account || other.provider !== "muse" || !hasLogin(other.name)) continue;
        try {
          const otherStatus = await b.call({ cmd: "status", account: other.name });
          if (otherStatus.vm_id === res.vm_id)
            setMsgs(m => [...m, { role: "origz", text: `Warning: ${account} and ${other.name} are the same Muse account (same VM). Log one in from a different browser profile if you wanted two accounts.` }]);
        } catch { /* other slot may be expired */ }
      }
      setThreads(await b.call({ cmd: "threads", account }));
    });
  }, [account, run]);

  const send = useCallback((text: string) => {
    const cmd = text.trim();
    if (cmd.startsWith("/")) {
      const [name, ...rest] = cmd.slice(1).split(/\s+/);
      if (name === "login") return login();
      if (name === "help") return setHelp(true);
      if (name === "threads" || name === "chats") { setSidebarFocus(true); return loadThreads(); }
      if (name === "main") {
        setActiveThread(null);
        run("loading main chat", async b => {
          const lines: Msg[] = await b.call({ cmd: "history", account, thread: null, limit: 30 });
          setMsgs(lines.length ? lines : [{ role: "origz", text: "(empty main chat)" }]);
          setStatus("main chat");
        });
        return;
      }
      if (name === "new") return run("new side chat", async b => {
        const res = await b.call({ cmd: "new_session", account, title: rest.join(" ") || undefined });
        setActiveThread(res.session_id);
        setMsgs([{ role: "origz", text: "New side chat. Type your first prompt." }]);
        setThreads(await b.call({ cmd: "threads", account }));
      });
      if (name === "default" && rest[0]) {
        if (cfg.accounts.some(a => a.name === rest[0])) {
          const next = { ...cfg, default: rest[0] };
          setCfg(next); saveConfig(next);
          setStatus(`default account: ${rest[0]}`);
        } else setStatus(`no account ${rest[0]}`);
        return;
      }
      if (name === "add" && rest.length === 2) {
        try {
          const next = addAccount(cfg, rest[0], rest[1]);
          setCfg(next); saveConfig(next);
          switchAccount(rest[1], next);
          setStatus(`added ${rest[1]} (${rest[0]}) — Ctrl+L to log in`);
        } catch (e: any) { setStatus(e.message); }
        return;
      }
      if (name === "account" && rest[0]) {
        if (cfg.accounts.some(a => a.name === rest[0])) switchAccount(rest[0]);
        else setStatus(`no account ${rest[0]} — /add muse ${rest[0]}`);
        return;
      }
      if (name === "pin") {
        setPinned(v => !v);
        setStatus(pinned ? "pool pin off — failover allowed" : `pinned to ${account} — no failover`);
        return;
      }
      if (name === "theme") {
        setLight(v => !v);
        setStatus(light ? "dark theme" : "light theme");
        return;
      }
      if (name === "remove" && rest[0]) {
        if (!cfg.accounts.some(a => a.name === rest[0])) { setStatus(`no account ${rest[0]}`); return; }
        if (confirmAction !== `remove:${rest[0]}`) {
          setConfirmAction(`remove:${rest[0]}`);
          setStatus(`type /remove ${rest[0]} again to confirm (folder moves to trash)`);
          return;
        }
        setConfirmAction(null);
        const accounts = cfg.accounts.filter(a => a.name !== rest[0]);
        const next = { default: cfg.default === rest[0] ? (accounts[0]?.name ?? "muse-office") : cfg.default, accounts };
        setCfg(next); saveConfig(next);
        trashAccountDir(rest[0]);
        if (account === rest[0] && accounts[0]) switchAccount(accounts[0].name, next);
        setStatus(`removed ${rest[0]} (folder in ~/.origz/trash)`);
        return;
      }
      if (name === "rename" && rest.length === 2) {
        try {
          const next = renameAccount(cfg, rest[0], rest[1]);
          renameAccountDir(rest[0], rest[1]);
          setCfg(next); saveConfig(next);
          if (account === rest[0]) setAccount(rest[1]);
          setStatus(`renamed ${rest[0]} → ${rest[1]}`);
        } catch (e: any) { setStatus(e.message); }
        return;
      }
      if (name === "clear") { setMsgs([]); return; }
      if (name === "search" && rest.length) {
        setView("Search");
        run("searching chats", async b => {
          const res = await b.call({ cmd: "call", account, method: "chat.search", body: { query: rest.join(" ") } });
          setPanelLines(summarize(res));
          setStatus(`search: ${rest.join(" ")}`);
        });
        return;
      }
      if (name === "export") {
        const path = `${process.env.HOME}/origz-chat-export.md`;
        const md = msgs.map(m => `## ${m.role}\n\n${m.text}`).join("\n\n");
        Bun.write(path, md).then(() => setStatus(`exported to ${path}`));
        return;
      }
      if (name === "approvals") return openPanel("Approvals");
      if (name === "pool") {
        if (rest[0] === "strategy" && !(STRATEGIES as string[]).includes(rest[1])) {
          setStatus(`unknown strategy ${rest[1] ?? ""} — ${STRATEGIES.join(" | ")}`);
        } else if (rest[0] === "strategy") {
          const state = loadPool();
          state.strategy = rest[1] as typeof state.strategy;
          savePool(state);
          setStatus(`pool strategy: ${rest[1]}`);
        } else {
          setMsgs(m => [...m, { role: "origz", text: poolStatus().join("\n") }]);
        }
        return;
      }
      if (name === "workspace") {
        if (!rest.length) {
          setMsgs(m => [...m, { role: "origz", text: cfg.workspace
            ? `workspace: ${cfg.workspace}\nGemini, Muse, and pool CLIs work in this folder. /workspace off to clear.`
            : "no workspace set — /workspace /path/to/project" }]);
          return;
        }
        const next = { ...cfg, workspace: rest[0] === "off" ? undefined : rest.join(" ") };
        setCfg(next); saveConfig(next);
        setStatus(next.workspace ? `workspace: ${next.workspace}` : "workspace cleared");
        return;
      }
      const panel = [...MUSE_VIEWS, ...POOL_VIEWS].find(v => v.toLowerCase() === name);
      if (panel) return openPanel(panel);
      setStatus(`unknown /${name} — /help /login /add /account /new /main /threads`);
      return;
    }
    setMsgs(m => [...m, { role: "you", text }]);
    const provider = cfg.accounts.find(a => a.name === account)?.provider ?? "muse";
    if (provider === "gemini-browser") {
      setPartial("");
      run(`${account} (Gemini) is thinking`, async b => {
        const order = pinned
          ? [account]
          : [account, ...poolAccounts("gemini-browser").map(a => a.name).filter(n => n !== account)];
        let lastError: Error | null = null;
        for (const name of order) {
          try {
            let prompt = cfg.workspace
              ? `${workspaceContext(cfg.workspace, text)}\n\n${toolInstructions(cfg.workspace)}\n\nTask: ${text}`
              : contextualPrompt(name, text);
            let reply = "";
            for (let step = 0; step < 8; step++) {
              const res = await b.call(
                { cmd: "gemini_send", account: name, text: prompt }, 150_000);
              reply = res.reply;
              const call = cfg.workspace ? parseToolCall(reply) : null;
              if (!call) break;
              setStatus(`tool: ${call.tool} ${call.path ?? call.query ?? call.command ?? ""}`);
              const result = await executeTool(cfg.workspace!, call);
              prompt = `Tool result (${call.tool}):\n${result}\n\nContinue the task. Call another tool or give the final answer.`;
            }
            appendContext(name, text, reply);
            setPartial("");
            setMsgs(m => [...m, { role: name, text: reply }]);
            setStatus(name === account ? "done" : `failover: ${account} → ${name}`);
            return;
          } catch (e: any) { lastError = e; }
        }
        throw lastError ?? new Error("gemini-browser send failed");
      });
      return;
    }
    if ((POOL_PROVIDERS as readonly string[]).includes(provider)) {
      setBusy(`${provider} pool is thinking`); busySince.current = Date.now();
      const controller = new AbortController();
      abortRef.current = controller;
      poolSendAll(provider, text, pinned
        ? { pinned: account, signal: controller.signal, workspace: cfg.workspace }
        : { preferred: account, signal: controller.signal, workspace: cfg.workspace })
        .then(res => {
          setMsgs(m => [...m, { role: res.account, text: res.text }]);
          setStatus(res.tried.length > 1
            ? `failover: ${res.tried.join(" → ")}`
            : `via ${res.account}`);
        })
        .catch((e: any) => {
          if (e.message === "cancelled") setStatus("cancelled");
          else {
            setMsgs(m => [...m, { role: "origz", text: `error: ${e.message}` }]);
            setStatus(`error: ${e.message}`);
          }
        })
        .finally(() => { setBusy(null); abortRef.current = null; });
      return;
    }
    run(`${account} is thinking`, async b => {
      let prompt = cfg.workspace
        ? `${workspaceContext(cfg.workspace, text)}\n\n${toolInstructions(cfg.workspace)}\n\nTask: ${text}`
        : text;
      let reply = "(no reply)";
      for (let step = 0; step < 8; step++) {
        const res = await b.call({ cmd: "send", account, text: prompt, thread: activeThread, wait: 300 }, 330_000);
        reply = res.reply ?? res.note ?? "(no reply)";
        const call = cfg.workspace ? parseToolCall(reply) : null;
        if (!call) break;
        setStatus(`tool: ${call.tool} ${call.path ?? call.query ?? call.command ?? ""}`);
        const result = await executeTool(cfg.workspace!, call);
        prompt = `Tool result (${call.tool}):\n${result}\n\nContinue the task. Call another tool or give the final answer.`;
      }
      setMsgs(m => [...m, { role: account, text: reply }]);
      setAnswered(prev => new Set(prev).add(activeThread ?? "main"));
      setStatus("done");
    });
  }, [account, activeThread, cfg, confirmAction, light, loadThreads, login, msgs, openPanel, pinned, run, switchAccount]);

  useEffect(() => {
    const t = setInterval(() => setTick(x => x + 1), 500);
    // Never block boot on the network: UI is usable immediately.
    setStatus(hasLogin(account) ? "ready — Tab loads chats · Ctrl+L switches profile" : "Ctrl+L to log in");
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useKeyboard(key => {
    if (picker) {
      if (key.name === "escape" || key.name === "q") setPicker(null);
      else if (key.name === "down" || key.name === "j") setPickerSel(s => Math.min(s + 1, picker.length - 1));
      else if (key.name === "up" || key.name === "k") setPickerSel(s => Math.max(s - 1, 0));
      else if (key.name === "return") useCandidate(picker[pickerSel]);
      else if (/^[1-9]$/.test(key.name)) {
        const i = Number(key.name) - 1;
        if (picker[i]) useCandidate(picker[i]);
      }
      return;
    }
    if (help) {
      if (key.name === "escape" || key.name === "f1" || key.name === "q") setHelp(false);
      else if (key.name === "down" || key.name === "j") setHelpScroll(s => s + 1);
      else if (key.name === "up" || key.name === "k") setHelpScroll(s => Math.max(0, s - 1));
      else if (key.name === "pagedown") setHelpScroll(s => s + 10);
      else if (key.name === "pageup") setHelpScroll(s => Math.max(0, s - 10));
      return;
    }
    if (palette) {
      const matches = PALETTE_COMMANDS.filter(c => c.includes(paletteFilter));
      if (key.name === "escape") { setPalette(false); setPaletteFilter(""); }
      else if (key.name === "down" || (key.name === "j" && key.ctrl)) setPaletteSel(s => Math.min(s + 1, matches.length - 1));
      else if (key.name === "up" || (key.name === "k" && key.ctrl)) setPaletteSel(s => Math.max(0, s - 1));
      else if (key.name === "backspace") { setPaletteFilter(f => f.slice(0, -1)); setPaletteSel(0); }
      else if (key.name === "return" && matches[paletteSel]) {
        const command = matches[paletteSel];
        setPalette(false); setPaletteFilter("");
        if (command.endsWith(" ")) {
          taRef.current?.setText(command);
          setInput(command);
          setStatus(`complete ${command.trim()} then Enter`);
        } else send(command);
      }
      else if (/^[a-z]$/.test(key.name) && !key.ctrl && !key.meta) {
        setPaletteFilter(f => f + key.name);
        setPaletteSel(0);
      }
      return;
    }
    if (accountPicker) {
      if (form) {
        // Form captures keys first so d/e/j/k/q can be typed into names.
        if (key.name === "escape") { setForm(null); return; }
        if (key.name === "tab" || key.name === "right" || key.name === "left") {
          if (form.mode === "add") {
            const dir = key.name === "left" ? -1 : 1;
            setForm(f => f && ({ ...f, provider: PROVIDERS[(PROVIDERS.indexOf(f.provider) + dir + PROVIDERS.length) % PROVIDERS.length], error: undefined }));
          }
          return;
        }
        if (key.name === "backspace") { setForm(f => f && ({ ...f, name: f.name.slice(0, -1), error: undefined })); return; }
        if (key.ctrl && key.name === "c") { setForm(f => f && ({ ...f, name: "", error: undefined })); return; }
        if (key.name === "return") {
          try {
            if (form.mode === "add") {
              const next = addAccount(cfg, form.provider, form.name.trim());
              setCfg(next); saveConfig(next);
              setAccountSel(next.accounts.length - 1);
              setForm(null);
              setStatus(`added ${form.name.trim()} (${form.provider}) — Enter switch · l login`);
            } else {
              const next = renameAccount(cfg, form.original!, form.name.trim());
              renameAccountDir(form.original!, form.name.trim());
              setCfg(next); saveConfig(next);
              if (account === form.original) setAccount(form.name.trim());
              setForm(null);
              setStatus(`renamed ${form.original} → ${form.name.trim()}`);
            }
          } catch (e: any) {
            setForm(f => f && ({ ...f, error: e.message }));
          }
          return;
        }
        if (!key.ctrl && !key.meta && key.sequence && /^[ -~]+$/.test(key.sequence)) {
          setForm(f => f && ({ ...f, name: f.name + key.sequence, error: undefined }));
        }
        return;
      }
      if (key.ctrl && key.name === "a") return; // already open; never fall into add
      if (key.name === "escape" || key.name === "q") setAccountPicker(false);
      else if (key.name === "down" || key.name === "j") setAccountSel(s => Math.min(s + 1, cfg.accounts.length - 1));
      else if (key.name === "up" || key.name === "k") setAccountSel(s => Math.max(s - 1, 0));
      else if (key.name === "a" && !key.ctrl && !key.meta) {
        setForm({ mode: "add", provider: PROVIDERS[0], name: "" });
      }
      else if (key.name === "d" && cfg.accounts[accountSel]) {
        const target = cfg.accounts[accountSel];
        if (confirmRemove === target.name) {
          const next = { ...cfg, accounts: cfg.accounts.filter(a => a.name !== target.name) };
          if (next.default === target.name) next.default = next.accounts[0]?.name ?? "muse-office";
          setCfg(next); saveConfig(next);
          trashAccountDir(target.name);
          if (account === target.name && next.accounts[0]) switchAccount(next.accounts[0].name, next);
          setConfirmRemove(null);
          setStatus(`removed ${target.name}`);
        } else {
          setConfirmRemove(target.name);
          setStatus(`press d again to remove ${target.name}`);
        }
      }
      else if (key.name === "e" && cfg.accounts[accountSel]) {
        const target = cfg.accounts[accountSel];
        setForm({ mode: "rename", provider: target.provider, name: target.name, original: target.name });
      }
      else if (key.name === "l" && cfg.accounts[accountSel]) {
        const target = cfg.accounts[accountSel];
        setAccountPicker(false);
        switchAccount(target.name);
        setTimeout(() => login(target.name), 50);
      }
      else if (key.name === "*" && cfg.accounts[accountSel]) {
        const next = { ...cfg, default: cfg.accounts[accountSel].name };
        setCfg(next); saveConfig(next);
        setStatus(`default account: ${next.default}`);
      }
      else if (key.name === "return" && cfg.accounts[accountSel]) {
        const next = cfg.accounts[accountSel];
        setAccountPicker(false);
        switchAccount(next.name);
      }
      return;
    }
    if ((key.ctrl && key.name === "a") || key.sequence === "\x01") {
      setAccountSel(Math.max(0, cfg.accounts.findIndex(a => a.name === account)));
      setAccountPicker(true);
      return;
    }
    if (key.name === "escape" && busy) {
      abortRef.current?.abort();
      bridgeRef.current?.cancelAll();
      setPartial("");
      setBusy(null);
      setStatus("cancelled");
      return;
    }
    if (key.name === "escape" && view !== "Chat") { setView("Chat"); return; }
    if ((key.ctrl && key.name === "l") || key.sequence === "\x0c") return login();
    if (key.ctrl && key.name === "c") {
      if (taRef.current?.plainText) { taRef.current.setText(""); setInput(""); }
      else renderer.destroy();
      return;
    }
    if (key.name === "f1") return setHelp(true);
    if (key.meta && /^[1-9]$/.test(key.name)) { const v = viewsFor(account)[Number(key.name) - 1]; if (v) openPanel(v); return; }
    if (key.ctrl && key.name === "n") return send("/new");
    if (key.name === "f2") return send("/approvals");
    if (key.ctrl && (key.name === "k" || key.name === "p")) {
      setPalette(true); setPaletteSel(0); setPaletteFilter("");
      return;
    }
    if (key.ctrl && key.name === "y") {
      const last = [...msgs].reverse().find(m => m.role !== "you");
      if (last) {
        process.stdout.write(`\x1b]52;c;${Buffer.from(last.text).toString("base64")}\x07`);
        setStatus("copied last reply");
      }
      return;
    }
    if (key.ctrl && key.name === "b") { setSidebarFocus(f => !f); return; }
    if (key.name === "tab") {
      if (providerOf(account) !== "muse") {
        setAccountSel(Math.max(0, cfg.accounts.findIndex(a => a.name === account)));
        setAccountPicker(true);
        return;
      }
      setView("Chat");
      setSidebarFocus(f => !f);
      if (!sidebarFocus && !threads.length) loadThreads();
      return;
    }
    if (view !== "Chat" && !picker && !accountPicker) {
      if (key.name === "down" || key.name === "j") { setPanelSel(s => Math.min(s + 1, panelLines.length - 1)); setConfirmAction(null); return; }
      if (key.name === "up" || key.name === "k") { setPanelSel(s => Math.max(s - 1, 0)); setConfirmAction(null); return; }
      if (key.name === "r") { openPanel(view); return; }
      const item = panelLines[panelSel] as PanelItem | undefined;
      const id = item?.id;
      const confirmed = (action: string) => {
        if (confirmAction === action) { setConfirmAction(null); return true; }
        setConfirmAction(action);
        setStatus(`press ${key.name} again to confirm: ${action}`);
        return false;
      };
      if (id && key.name === "d") {
        const methods: Record<string, string> = {
          Feed: "feed.unit.delete", Goals: "goals.delete", Tasks: "tasks.delete", Mail: "email.messages.delete",
        };
        const method = methods[view];
        if (method && confirmed(`delete ${item.title}`)) run(`deleting from ${view}`, async b => {
          await b.call({ cmd: "call", account, method, body: { id, unit_id: id, goal_id: id, job_id: id, message_id: id } });
          openPanel(view);
        });
        return;
      }
      if (id && view === "Feed" && key.name === "l") {
        run("reacting", async b => {
          await b.call({ cmd: "call", account, method: "feed.unit.reaction", body: { unit_id: id, reaction: "like" } });
          setStatus("liked");
        });
        return;
      }
      if (id && view === "Ideas" && key.name === "x") {
        if (confirmed(`execute idea ${item.title}`)) run("executing idea", async b => {
          await b.call({ cmd: "call", account, method: "api.idea-cards.execute", body: { ideaCardId: id } });
          setStatus("idea executing — check Chat");
        });
        return;
      }
      if (id && view === "Approvals" && (key.name === "a" || key.name === "x")) {
        const decision = key.name === "a" ? "approve" : "deny";
        if (confirmed(`${decision} ${item.title}`)) run(`${decision} approval`, async b => {
          await b.call({ cmd: "call", account, method: "egress.approval.decide",
            body: { approval_id: id, decision, approved: decision === "approve" } });
          openPanel(view);
        });
        return;
      }
      if (id && view === "Tasks" && (key.name === "p" || key.name === "u" || key.name === "return")) {
        const method = key.name === "p" ? "tasks.pause" : key.name === "u" ? "tasks.resume" : "tasks.run";
        const label = key.name === "p" ? "pause" : key.name === "u" ? "resume" : "run";
        if (label === "run" && !confirmed(`run task ${item.title}`)) return;
        run(`${label} task`, async b => {
          await b.call({ cmd: "call", account, method, body: { job_id: id } });
          openPanel(view);
        });
        return;
      }
      if (id && view === "Files" && key.name === "return") {
        run("reading file", async b => {
          const res = await b.call({ cmd: "call", account, method: "fs.read", body: { path: id } });
          const content = typeof res === "string" ? res : (res.content ?? res.text ?? JSON.stringify(res, null, 2));
          setPanelLines([{ title: id, meta: "file", body: String(content).slice(0, 6000) }]);
        });
        return;
      }
      if (id && key.name === "return") {
        const methods: Record<string, string> = {
          Feed: "feed.unit", Goals: "goals.get", Ideas: "api.idea-cards.detail",
          Mail: "email.threads.get", Connectors: "connectors.get",
        };
        const method = methods[view];
        if (method) run(`loading ${view} detail`, async b => {
          const detail = await b.call({ cmd: "call", account, method,
            body: { id, unit_id: id, goal_id: id, ideaCardId: id, thread_id: id } });
          setPanelLines(summarize(detail));
        });
        return;
      }
    }
    if (sidebarFocus) {
      if (key.name === "escape") setSidebarFocus(false);
      else if (key.name === "down" || key.name === "j") setThreadSel(s => Math.min(s + 1, threads.length - 1));
      else if (key.name === "up" || key.name === "k") setThreadSel(s => Math.max(s - 1, 0));
      else if (key.name === "return" && threads[threadSel]) {
        const t = threads[threadSel];
        setActiveThread(t.id); setSidebarFocus(false);
        run("loading thread", async b => {
          const lines: Msg[] = await b.call({ cmd: "history", account, thread: t.id, limit: 30 });
          setMsgs(lines.length ? lines : [{ role: "origz", text: "(empty thread)" }]);
          setStatus(t.title);
        });
      }
    }
  });

  const elapsed = busy ? Math.floor((Date.now() - busySince.current) / 1000) : 0;
  const showSidebar = width >= 90;

  return (
    <box width="100%" height="100%" flexDirection="column" backgroundColor={T.bg}>
      <box flexDirection="row" height={3} border borderColor={T.border} backgroundColor={T.panel} paddingX={1} gap={1}>
        <text fg={T.accent} attributes={TextAttributes.BOLD}>◆ origz</text>
        {viewsFor(account).map((v, i) => (
          <box key={v} onMouseDown={() => openPanel(v)} backgroundColor={view === v ? T.accent : undefined} paddingX={1}>
            <text fg={view === v ? T.bg : T.muted}>{i + 1}{width >= 110 ? ` ${v}` : ""}</text>
          </box>
        ))}
        <box flexGrow={1} />
        {width >= 70 && <text fg={T.violet}>{account.slice(0, Math.max(8, width - 60))}{activeThread ? " · side" : ""}{pinned ? " · pinned" : ""}</text>}
      </box>

      <box flexDirection="row" flexGrow={1} minHeight={0}>
        {showSidebar && view === "Chat" && providerOf(account) === "muse" && (
          <box width={32} border borderColor={sidebarFocus ? T.accent : T.border} backgroundColor={T.panel}
               flexDirection="column" paddingX={1} title={sidebarFocus ? "Chats — j/k Enter" : "Chats — Tab"}>
            <box onMouseDown={() => { setActiveThread(null); setSidebarFocus(false); setStatus("main chat"); }}>
              <text fg={T.accent}>{activeThread ? "○" : "●"} main chat{answered.has("main") ? " ✓ answered" : ""}</text>
            </box>
            {threads.length === 0 && <text fg={T.muted}>Tab: load side chats</text>}
            {threads.map((t, i) => (
              <box key={t.id} onMouseDown={() => { setThreadSel(i); setSidebarFocus(true); }}>
                <text fg={sidebarFocus && i === threadSel ? T.text : T.muted} wrapMode="none">
                  {activeThread === t.id ? "●" : t.pinned ? "📌" : "○"} {t.title.slice(0, 22)}{answered.has(t.id) ? " ✓" : ""}
                </text>
              </box>
            ))}
            <text fg={T.muted}>Ctrl+N new · Ctrl+L login</text>
          </box>
        )}

        <box flexGrow={1} flexDirection="column" minHeight={0}>
          {view === "Chat" ? (
            <>
              <scrollbox flexGrow={1} minHeight={0} stickyScroll stickyStart="bottom" scrollY
                         border borderColor={T.border} backgroundColor={T.panel} paddingX={1}>
                {msgs.map((m, i) => (
                  <box key={i} flexDirection="column" marginBottom={1} flexShrink={0} width="100%">
                    <text fg={m.role === "you" ? T.green : m.role === "origz" ? T.yellow : T.accent}
                          attributes={TextAttributes.BOLD}>{m.role}</text>
                    <Markdown text={m.text} light={light} />
                  </box>
                ))}
                {partial && (
                  <box flexDirection="column" marginBottom={1} flexShrink={0} width="100%">
                    <text fg={T.accent} attributes={TextAttributes.BOLD}>{account} ▸</text>
                    <Markdown text={partial} light={light} />
                  </box>
                )}
                {busy && (
                  <box flexDirection="column">
                    <text fg={T.yellow}>◐ {busy}… {elapsed}s</text>
                    {progressSteps.map((step, i) => (
                      <text key={i} fg={T.muted}>{"  "}{i === progressSteps.length - 1 ? "▸" : "✓"} {step}</text>
                    ))}
                  </box>
                )}
              </scrollbox>
              <box height={Math.min(8, 2 + input.split("\n").length)} border borderColor={sidebarFocus ? T.border : T.accent} backgroundColor={T.panel} paddingX={1}>
                <textarea ref={taRef} onContentChange={() => setInput(taRef.current?.plainText ?? "")}
                       focused={!sidebarFocus && !picker && !help && !accountPicker && !palette}
                       placeholder="Type a prompt… Enter send · Shift+Enter newline · /help · Ctrl+L login · Ctrl+A accounts"
                       keyBindings={[
                         { name: "return", action: "submit" },
                         { name: "return", shift: true, action: "newline" },
                         { name: "return", meta: true, action: "newline" },
                         { name: "j", ctrl: true, action: "newline" },
                       ]}
                       onSubmit={() => {
                         const value = taRef.current?.plainText ?? input;
                         if (value.trim()) { send(value); taRef.current?.setText(""); setInput(""); }
                       }} />
              </box>
            </>
          ) : (
            <scrollbox flexGrow={1} minHeight={0} border borderColor={T.border} backgroundColor={T.panel} paddingX={1} title={view}>
              {busy && (
                  <box flexDirection="column">
                    <text fg={T.yellow}>◐ {busy}… {elapsed}s</text>
                    {progressSteps.map((step, i) => (
                      <text key={i} fg={T.muted}>{"  "}{i === progressSteps.length - 1 ? "▸" : "✓"} {step}</text>
                    ))}
                  </box>
                )}
              {panelLines.map((item, i) => (
                <box key={i} flexDirection="column" border borderColor={i === panelSel ? T.accent : T.border} paddingX={1} marginBottom={1} onMouseDown={() => setPanelSel(i)}>
                  <text fg={T.accent} attributes={TextAttributes.BOLD} wrapMode="word">{item.title}</text>
                  {item.meta ? <text fg={T.muted}>{item.meta}</text> : null}
                  {item.body ? <Markdown text={item.body} light={light} /> : null}
                </box>
              ))}
            </scrollbox>
          )}
        </box>
      </box>

      <box height={1} paddingX={1} flexDirection="row" gap={2}>
        <text fg={busy ? T.yellow : T.muted} wrapMode="none">{(busy ? `◐ ${busy}… ${elapsed}s` : status).slice(0, Math.max(20, width - 55))}</text>
        <box flexGrow={1} />
        <text fg={T.muted}>{width >= 100 ? "Ctrl+A accounts · Ctrl+L login · Ctrl+K palette · Alt+1..9 panel · F1 help" : width >= 70 ? "Ctrl+A · Ctrl+L · Ctrl+K · F1" : "F1 help"}</text>
      </box>

      {picker && (
        <box position="absolute" left={Math.max(2, Math.floor(width / 2) - 40)} top={4} width={80}
             border borderColor={T.accent} backgroundColor={T.panel} flexDirection="column" paddingX={2} paddingY={1}
             title={`Login ${account} — pick a browser profile`}>
          {picker.map((c, i) => (
            <box key={c.index} onMouseDown={() => useCandidate(c)}
                 backgroundColor={i === pickerSel ? T.accent : undefined} paddingX={1}>
              <text fg={i === pickerSel ? T.bg : T.text}>
                {i + 1}. {c.browser} · {c.profile}
                {c.expiry_ms ? ` · expires in ${Math.max(0, Math.floor((c.expiry_ms - Date.now()) / 86400000))}d` : ""}
              </text>
            </box>
          ))}
          <text fg={T.muted}>↑↓/number/click to pick · Enter imports · Esc cancels. A profile is the account signed in there.</text>
        </box>
      )}

      {accountPicker && (
        <box position="absolute" left={Math.max(1, Math.floor(width / 2) - 40)} top={3}
             width={Math.min(80, width - 2)}
             border borderColor={T.accent} backgroundColor={T.panel} flexDirection="column" paddingX={2} paddingY={1}
             title={form ? (form.mode === "add" ? "Add account" : `Rename ${form.original}`)
                          : "Accounts — Enter switch · a add · e edit · d remove · l login · * default · Esc"}>
          {cfg.accounts.map((a, i) => {
            const pct = usagePercent(a.provider, a.name);
            return (
              <box key={a.name} paddingX={1}
                   backgroundColor={i === accountSel ? T.accent : undefined}
                   onMouseDown={() => {
                     setAccountPicker(false);
                     switchAccount(a.name);
                   }}>
                <text fg={i === accountSel ? T.bg : T.text}>
                  {a.name === account ? "●" : "○"} {a.name}{a.name === cfg.default ? " *" : ""} · {a.provider} · {bar(pct, 12)} {pct}% · {loginState(a)}
                </text>
              </box>
            );
          })}
          {form ? (
            <box flexDirection="column" marginTop={1} border borderColor={T.yellow} paddingX={1}>
              <text fg={T.text}>
                provider: {PROVIDERS.map(pr => pr === form.provider ? `[${pr}]` : pr).join(" ")}
                {form.mode === "add" ? "  (Tab/←/→)" : ""}
              </text>
              <text fg={T.text}>name: {form.name}▌</text>
              {form.error ? <text fg={T.red}>{form.error}</text> : null}
              <text fg={T.muted}>Enter save · Esc back to accounts</text>
            </box>
          ) : (
            <text fg={T.muted}>a add · e edit · d remove (twice) · l login · * default</text>
          )}
        </box>
      )}

      {palette && (
        <box position="absolute" left={Math.max(2, Math.floor(width / 2) - 32)} top={3} width={64}
             border borderColor={T.accent} backgroundColor={T.panel} flexDirection="column" paddingX={2} paddingY={1}
             title={`Command palette${paletteFilter ? ` — ${paletteFilter}` : ""}`}>
          {PALETTE_COMMANDS.filter(c => c.includes(paletteFilter)).slice(0, 14).map((command, i) => (
            <box key={command} paddingX={1} backgroundColor={i === paletteSel ? T.accent : undefined}
                 onMouseDown={() => { setPalette(false); setPaletteFilter(""); send(command.trim()); }}>
              <text fg={i === paletteSel ? T.bg : T.text}>{command}</text>
            </box>
          ))}
          <text fg={T.muted}>type to filter · ↑↓ move · Enter run · Esc close</text>
        </box>
      )}

      {help && (
        <box position="absolute" left={Math.max(1, Math.floor(width / 2) - 40)} top={2}
             width={Math.min(80, width - 2)} height={Math.max(10, height - 4)}
             border borderColor={T.accent} backgroundColor={T.panel} flexDirection="column" paddingX={2} paddingY={1}
             title="Help — j/k scroll · Esc close">
          {[
            "KEYS",
            "Ctrl+A accounts (a add, e edit, d remove twice, * default, Enter switch)",
            "Ctrl+L login (browser profile picker, or vendor login for pool providers)",
            "Ctrl+K command palette, F2 approvals (a approve, x deny, press twice)",
            "Ctrl+N new side chat, Ctrl+B sidebar, Ctrl+Y copy last reply",
            "Tab chats sidebar (muse) / accounts (pool), j/k move, Enter open",
            "Alt+1..9 sections (provider-aware tabs), click tabs and chats",
            "Panels: j/k select, Enter detail/run, d delete twice, r refresh",
            "Feed l like · Ideas x execute twice · Tasks p pause, u resume",
            "Enter send, Shift+Enter / Alt+Enter / Ctrl+J newline",
            "Esc cancel work / back to Chat, Ctrl+C clear input, again to quit",
            "",
            "COMMANDS",
            "/login, /add <provider> <name>, /account <name>, /default <name>",
            "/remove <name> (twice), /rename <old> <new>, /new [title]",
            "/main, /threads, /search <query>, /export, /approvals, /clear",
            "/pool, /pool strategy round-robin|least-used|failover, /pin, /theme",
            "/feed /goals /ideas /tasks /mail /files /spaces /connectors",
            "",
            "PROVIDERS",
            "muse: personal muse.ai agent, login from browser profile",
            "gemini-browser: Gemini web, Google session from browser profile",
            "claude / gemini / copilot / codex: vendor CLI pool",
            "Pool rotates accounts, fails over on limits, keeps context.",
            "/pin locks sends to the selected account (no failover).",
            "",
            "CLI",
            "origz doctor, login, auth list|export, status, threads, history",
            "origz send <text>, pool status|strategy|send, add|rm|rename|use|ls",
            "origz feed|goals|ideas|tasks|mail|spaces|connectors|search|approvals",
            "origz raw <method> [json], usage, update, --version, --account <name>",
          ].slice(helpScroll, helpScroll + Math.max(6, height - 8))
           .map((line, i) => <text key={i} fg={T.text} wrapMode="word">{line || " "}</text>)}
        </box>
      )}
    </box>
  );
}
