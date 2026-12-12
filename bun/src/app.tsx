import { TextAttributes } from "@opentui/core";
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bridge, ensureBridgeDeps, hasLogin, loadConfig, saveConfig, type Config } from "./bridge";
import { POOL_PROVIDERS, bar, loadPool, poolSend, poolStatus, savePool, usagePercent } from "./pool";
import { Markdown } from "./markdown";

const T = {
  bg: "#0b0e14", panel: "#11151f", border: "#232a3a", text: "#e6e9f0",
  muted: "#8b93a7", accent: "#7dd3fc", green: "#4ade80", yellow: "#facc15",
  red: "#f87171", violet: "#c4b5fd",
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
};

interface Msg { role: string; text: string }
interface Thread { id: string; title: string; pinned: boolean }
interface Candidate { index: number; browser: string; profile: string; expiry_ms: number }

interface PanelItem { title: string; meta: string; body: string; id?: string }

function pick(obj: any, keys: string[]): string {
  for (const k of keys) {
    const v = obj?.[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number") return String(v);
  }
  return "";
}

function summarize(value: any): PanelItem[] {
  const list = value?.units ?? value?.goals ?? value?.cards ?? value?.ideas ??
    value?.schedules ?? value?.threads ?? value?.sessions ?? value?.spaces ??
    value?.data ?? (Array.isArray(value) ? value : null);
  if (!Array.isArray(list)) {
    const text = pick(value, ["title", "name", "summary", "status"]) || "Nothing here yet.";
    return [{ title: text, meta: "", body: pick(value, ["description", "body", "detail"]) }];
  }
  if (!list.length) return [{ title: "(empty)", meta: "", body: "No items returned." }];
  return list.slice(0, 50).map((item: any) => {
    const nested = item.unit ?? item.card ?? item.goal ?? item.idea ?? item;
    const title = pick(nested, ["title", "name", "subject", "headline", "label"]) ||
      pick(item, ["title", "name"]) || "Untitled";
    const when = pick(nested, ["published_at", "created_at", "updated_at", "date", "cadence", "schedule"]);
    const status = pick(nested, ["status", "state", "kind", "type", "source"]);
    const body = pick(nested, ["summary", "snippet", "description", "body", "text", "preview", "detail"]);
    return {
      id: pick(nested, ["id", "unit_id", "goal_id", "card_id", "thread_id"]) || undefined,
      title: title.slice(0, 110),
      meta: [status, when ? when.slice(0, 16).replace("T", " ") : ""].filter(Boolean).join(" · "),
      body: body.slice(0, 280),
    };
  });
}

export function App() {
  const renderer = useRenderer();
  const { width } = useTerminalDimensions();
  const [cfg, setCfg] = useState<Config>(() => loadConfig());
  const [account, setAccount] = useState(cfg.default);
  const [view, setView] = useState<View>("Chat");
  const [accountPicker, setAccountPicker] = useState(false);
  const [accountSel, setAccountSel] = useState(0);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([{
    role: "origz",
    text: hasLogin(cfg.default)
      ? "Ready. Type a prompt, Enter to send. Tab: chats · Ctrl+A: accounts · Ctrl+L: login · Alt+1..7: panels · F1: help"
      : "Not logged in. Press Ctrl+L and pick a browser profile signed in to muse.ai.",
  }]);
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
    }
    return bridgeRef.current;
  }, []);

  const run = useCallback(async (label: string, fn: (b: Bridge) => Promise<void>) => {
    setBusy(label); busySince.current = Date.now(); setProgressSteps([label]);
    try { await fn(await bridge()); }
    catch (e: any) { setStatus(`error: ${e.message}`); setMsgs(m => [...m, { role: "origz", text: `error: ${e.message}` }]); }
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
    if (v === "Pool" || v === "Usage") { setPanelLines(poolStatus().map(line => ({ title: line, meta: "", body: "" }))); return; }
    if (v === "Accounts") {
      setPanelLines(cfg.accounts.map(a => {
        const pct = usagePercent(a.provider, a.name);
        return {
          title: `${a.name === account ? "●" : "○"} ${a.name}`,
          meta: a.provider,
          body: `${bar(pct)} ${pct}% of ${a.provider} pool sends`,
        };
      }));
      return;
    }
    if (v === "Files") { setPanelLines([{ title: "Files", meta: "", body: "Files arrive in chat replies; ask Muse to list them." }]); return; }
    run(`loading ${v}`, async b => {
      const [method, body] = PANEL_METHOD[v];
      setPanelLines(summarize(await b.call({ cmd: "call", account, method, body })));
      setStatus(v);
    });
  }, [account, run]);

  const vendorLogin = useCallback(async (provider: string) => {
    const { join } = await import("node:path");
    const { ORIGZ_HOME } = await import("./bridge");
    const dir = join(ORIGZ_HOME, "accounts", account);
    const env = { ...process.env };
    let cmd: string[];
    if (provider === "claude") { env.CLAUDE_CONFIG_DIR = dir; cmd = ["claude", "auth", "login"]; }
    else if (provider === "gemini") { env.GEMINI_HOME = dir; env.HOME = dir; cmd = ["gemini"]; }
    else { env.COPILOT_HOME = dir; delete env.GH_TOKEN; delete env.GITHUB_TOKEN; cmd = ["copilot", "login"]; }
    setStatus(`running ${cmd.join(" ")} — complete login, then exit that CLI`);
    await renderer.suspend();
    try {
      const proc = Bun.spawn(cmd, { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
      await proc.exited;
    } catch (e: any) {
      console.error(`${provider} CLI not found? Install it first. ${e.message}`);
    }
    await renderer.resume();
    setStatus(`${provider} login finished for ${account} — send a chat to verify`);
  }, [account, renderer]);

  const login = useCallback(() => {
    const provider = cfg.accounts.find(a => a.name === account)?.provider ?? "muse";
    if (["claude", "gemini", "copilot"].includes(provider)) {
      void vendorLogin(provider);
      return;
    }
    return run("scanning browser profiles", async b => {
    const isGemini = cfg.accounts.find(a => a.name === account)?.provider === "gemini-browser";
    const candidates: Candidate[] = await b.call(
      { cmd: isGemini ? "gemini_candidates" : "candidates", account });
    if (!candidates.length) {
      setMsgs(m => [...m, { role: "origz", text: "No muse.ai login in any browser profile. Sign in at muse.ai first (Firefox/Chrome/Brave/Arc/Edge), then Ctrl+L again." }]);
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
      setThreads(await b.call({ cmd: "threads", account }));
    });
  }, [account, run]);

  const send = useCallback((text: string) => {
    if (adding) {
      const name = text.trim().split(/\s+/)[0];
      if (name) {
        const next = { ...cfg, accounts: [...cfg.accounts.filter(a => a.name !== name), { name, provider: adding }] };
        setCfg(next); saveConfig(next); setAccount(name);
        setStatus(`added ${name} (${adding}) — Ctrl+L to log in`);
      }
      setAdding(null);
      return;
    }
    if (editing) {
      const newName = text.trim().split(/\s+/)[0];
      if (newName && newName !== editing) {
        const next = {
          default: cfg.default === editing ? newName : cfg.default,
          accounts: cfg.accounts.map(a => a.name === editing ? { ...a, name: newName } : a),
        };
        setCfg(next); saveConfig(next);
        if (account === editing) setAccount(newName);
        setStatus(`renamed ${editing} → ${newName}`);
      }
      setEditing(null);
      return;
    }
    const cmd = text.trim();
    if (cmd.startsWith("/")) {
      const [name, ...rest] = cmd.slice(1).split(/\s+/);
      if (name === "login") return login();
      if (name === "help") return setHelp(true);
      if (name === "threads" || name === "chats") { setSidebarFocus(true); return loadThreads(); }
      if (name === "main") { setActiveThread(null); setStatus("main chat"); return; }
      if (name === "new") return run("new side chat", async b => {
        const res = await b.call({ cmd: "new_session", account, title: rest.join(" ") || undefined });
        setActiveThread(res.session_id);
        setMsgs([{ role: "origz", text: "New side chat. Type your first prompt." }]);
        setThreads(await b.call({ cmd: "threads", account }));
      });
      if (name === "add" && rest.length === 2) {
        const next = { ...cfg, accounts: [...cfg.accounts.filter(a => a.name !== rest[1]), { name: rest[1], provider: rest[0] }] };
        setCfg(next); saveConfig(next); setAccount(rest[1]);
        setStatus(`added ${rest[1]} — Ctrl+L to log in`);
        return;
      }
      if (name === "account" && rest[0]) {
        if (cfg.accounts.some(a => a.name === rest[0])) {
          setAccount(rest[0]); setActiveThread(null); setThreads([]);
          setStatus(`switched to ${rest[0]}`);
        } else setStatus(`no account ${rest[0]} — /add muse ${rest[0]}`);
        return;
      }
      if (name === "remove" && rest[0]) {
        const next = { ...cfg, accounts: cfg.accounts.filter(a => a.name !== rest[0]) };
        setCfg(next); saveConfig(next);
        setStatus(`removed ${rest[0]}`);
        return;
      }
      if (name === "rename" && rest.length === 2) {
        const next = { ...cfg, accounts: cfg.accounts.map(a => a.name === rest[0] ? { ...a, name: rest[1] } : a) };
        setCfg(next); saveConfig(next);
        if (account === rest[0]) setAccount(rest[1]);
        setStatus(`renamed ${rest[0]} → ${rest[1]}`);
        return;
      }
      if (name === "clear") { setMsgs([]); return; }
      if (name === "search" && rest.length) {
        run("searching chats", async b => {
          const res = await b.call({ cmd: "call", account, method: "chat.search", body: { query: rest.join(" ") } });
          setMsgs(m => [...m, { role: "origz", text: JSON.stringify(res, null, 2).slice(0, 4000) }]);
        });
        return;
      }
      if (name === "export") {
        const path = `${process.env.HOME}/origz-chat-export.md`;
        const md = msgs.map(m => `## ${m.role}\n\n${m.text}`).join("\n\n");
        Bun.write(path, md).then(() => setStatus(`exported to ${path}`));
        return;
      }
      if (name === "approvals") {
        run("loading approvals", async b => {
          const res = await b.call({ cmd: "call", account, method: "egress.approvals", body: null });
          setMsgs(m => [...m, { role: "origz", text: JSON.stringify(res, null, 2).slice(0, 4000) }]);
        });
        return;
      }
      if (name === "pool") {
        if (rest[0] === "strategy" && ["round-robin", "least-used", "failover"].includes(rest[1])) {
          const state = loadPool();
          state.strategy = rest[1] as typeof state.strategy;
          savePool(state);
          setStatus(`pool strategy: ${rest[1]}`);
        } else {
          setMsgs(m => [...m, { role: "origz", text: poolStatus().join("\n") }]);
        }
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
      run(`${account} (Gemini) is thinking`, async b => {
        const res = await b.call({ cmd: "gemini_send", account, text }, 150_000);
        setMsgs(m => [...m, { role: account, text: res.reply }]);
        setStatus("done");
      });
      return;
    }
    if ((POOL_PROVIDERS as readonly string[]).includes(provider)) {
      setBusy(`${provider} pool is thinking`); busySince.current = Date.now();
      poolSend(provider, text)
        .then(res => {
          setMsgs(m => [...m, { role: res.account, text: res.text }]);
          setStatus(res.tried.length > 1
            ? `failover: ${res.tried.join(" → ")}`
            : `via ${res.account}`);
        })
        .catch((e: any) => {
          setMsgs(m => [...m, { role: "origz", text: `error: ${e.message}` }]);
          setStatus(`error: ${e.message}`);
        })
        .finally(() => setBusy(null));
      return;
    }
    run(`${account} is thinking`, async b => {
      const res = await b.call({ cmd: "send", account, text, thread: activeThread, wait: 300 }, 330_000);
      setMsgs(m => [...m, { role: account, text: res.reply ?? res.note ?? "(no reply)" }]);
      setAnswered(prev => new Set(prev).add(activeThread ?? "main"));
      setStatus("done");
    });
  }, [account, activeThread, adding, cfg, editing, loadThreads, login, openPanel, run]);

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
    if (help) { setHelp(false); return; }
    if (accountPicker) {
      if (key.name === "escape" || key.name === "q") setAccountPicker(false);
      else if (key.name === "down" || key.name === "j") setAccountSel(s => Math.min(s + 1, cfg.accounts.length - 1));
      else if (key.name === "up" || key.name === "k") setAccountSel(s => Math.max(s - 1, 0));
      else if (key.name === "a") {
        const providers = ["muse", "claude", "gemini", "copilot", "gemini-browser"];
        setAdding(providers[0]);
        setAccountPicker(false);
        setStatus("add account: Tab cycles provider, type name, Enter saves");
      }
      else if (key.name === "d" && cfg.accounts[accountSel]) {
        const target = cfg.accounts[accountSel];
        if (confirmRemove === target.name) {
          const next = { ...cfg, accounts: cfg.accounts.filter(a => a.name !== target.name) };
          if (next.default === target.name) next.default = next.accounts[0]?.name ?? "muse-office";
          setCfg(next); saveConfig(next);
          if (account === target.name && next.accounts[0]) setAccount(next.accounts[0].name);
          setConfirmRemove(null);
          setStatus(`removed ${target.name}`);
        } else {
          setConfirmRemove(target.name);
          setStatus(`press d again to remove ${target.name}`);
        }
      }
      else if (key.name === "e" && cfg.accounts[accountSel]) {
        setEditing(cfg.accounts[accountSel].name);
        setInput(cfg.accounts[accountSel].name);
        setAccountPicker(false);
        setStatus("edit name, Enter save · Esc cancel");
      }
      else if (key.name === "return" && cfg.accounts[accountSel]) {
        const next = cfg.accounts[accountSel];
        setAccount(next.name); setActiveThread(null); setThreads([]); setView("Chat");
        setAccountPicker(false);
        setStatus(`switched to ${next.name} (${next.provider})`);
      }
      return;
    }
    if ((key.ctrl && key.name === "a") || key.sequence === "\x01") {
      setAccountSel(Math.max(0, cfg.accounts.findIndex(a => a.name === account)));
      setAccountPicker(true);
      return;
    }
    if (key.name === "escape" && busy) { setBusy(null); setStatus("cancelled"); return; }
    if ((key.ctrl && key.name === "l") || key.sequence === "\x0c") return login();
    if (key.ctrl && key.name === "c") {
      if (input) setInput("");
      else renderer.destroy();
      return;
    }
    if (key.name === "f1") return setHelp(true);
    if (key.meta && /^[1-7]$/.test(key.name)) { const v = viewsFor(account)[Number(key.name) - 1]; if (v) openPanel(v); return; }
    if (key.ctrl && key.name === "n") return send("/new");
    if (key.name === "f2") return send("/approvals");
    if (key.ctrl && (key.name === "k" || key.name === "p")) {
      setMsgs(m => [...m, { role: "origz", text: "Palette: /login /add /account /pool /new /main /threads /search <q> /export /approvals /feed /goals /ideas /tasks /mail /spaces /connectors /clear /help" }]);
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
    if (key.name === "tab" && adding) {
      const providers = ["muse", "claude", "gemini", "copilot", "gemini-browser"];
      setAdding(providers[(providers.indexOf(adding) + 1) % providers.length]);
      return;
    }
    if (key.name === "tab") {
      setView("Chat");
      setSidebarFocus(f => !f);
      if (!sidebarFocus && !threads.length) loadThreads();
      return;
    }
    if (view !== "Chat" && !picker && !accountPicker) {
      if (key.name === "down" || key.name === "j") { setPanelSel(s => Math.min(s + 1, panelLines.length - 1)); return; }
      if (key.name === "up" || key.name === "k") { setPanelSel(s => Math.max(s - 1, 0)); return; }
      if (key.name === "r") { openPanel(view); return; }
      const item = panelLines[panelSel] as any;
      const id = item?.id;
      if (id && key.name === "d") {
        const methods: Record<string, string> = {
          Feed: "feed.unit.delete", Goals: "goals.delete", Tasks: "tasks.delete", Mail: "email.messages.delete",
        };
        const method = methods[view];
        if (method) run(`deleting from ${view}`, async b => {
          await b.call({ cmd: "call", account, method, body: { id, unit_id: id, goal_id: id, task_id: id, message_id: id } });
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
        run("executing idea", async b => {
          await b.call({ cmd: "call", account, method: "api.idea-cards.execute", body: { id, card_id: id } });
          setStatus("idea executing — check Chat");
        });
        return;
      }
      if (id && view === "Tasks" && (key.name === "p" || key.name === "return")) {
        run(key.name === "p" ? "pausing task" : "running task", async b => {
          await b.call({ cmd: "call", account, method: key.name === "p" ? "tasks.pause" : "tasks.run", body: { id, task_id: id } });
          openPanel(view);
        });
        return;
      }
      if (id && key.name === "return") {
        const methods: Record<string, string> = {
          Feed: "feed.unit", Goals: "goals.get", Ideas: "api.idea-cards.detail", Mail: "email.threads.get",
        };
        const method = methods[view];
        if (method) run(`loading ${view} detail`, async b => {
          const detail = await b.call({ cmd: "call", account, method, body: { id, unit_id: id, goal_id: id, card_id: id, thread_id: id } });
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
            <text fg={view === v ? T.bg : T.muted}>{i + 1} {v}</text>
          </box>
        ))}
        <box flexGrow={1} />
        <text fg={T.violet}>{account}{activeThread ? " · side chat" : " · main"}</text>
      </box>

      <box flexDirection="row" flexGrow={1} minHeight={0}>
        {showSidebar && view === "Chat" && (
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
                    <Markdown text={m.text} />
                  </box>
                ))}
                {busy && (
                  <box flexDirection="column">
                    <text fg={T.yellow}>◐ {busy}… {elapsed}s</text>
                    {progressSteps.map((step, i) => (
                      <text key={i} fg={T.muted}>{"  "}{i === progressSteps.length - 1 ? "▸" : "✓"} {step}</text>
                    ))}
                  </box>
                )}
              </scrollbox>
              {adding && <text fg={T.yellow}>Add account · provider: {adding} (Tab to change) · type a name, Enter saves</text>}
              {editing && <text fg={T.yellow}>Rename {editing}: type the new name, Enter saves</text>}
              <box height={Math.min(8, 2 + input.split("\n").length)} border borderColor={sidebarFocus ? T.border : T.accent} backgroundColor={T.panel} paddingX={1}>
                <textarea ref={taRef} onContentChange={() => setInput(taRef.current?.plainText ?? "")}
                       focused={!sidebarFocus && !picker && !help && !accountPicker}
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
                  {item.body ? <Markdown text={item.body} /> : null}
                </box>
              ))}
            </scrollbox>
          )}
        </box>
      </box>

      <box height={1} paddingX={1} flexDirection="row" gap={2}>
        <text fg={busy ? T.yellow : T.muted}>{busy ? `◐ ${busy}… ${elapsed}s` : status}</text>
        <box flexGrow={1} />
        <text fg={T.muted}>Ctrl+A accounts · Ctrl+L login · Tab chats · Alt+1..7 panel · F1 help</text>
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
        <box position="absolute" left={Math.max(2, Math.floor(width / 2) - 40)} top={4} width={80}
             border borderColor={T.accent} backgroundColor={T.panel} flexDirection="column" paddingX={2} paddingY={1}
             title="Accounts — ↑↓ move · Enter switch · a add · e edit · d remove · Esc close">
          {cfg.accounts.map((a, i) => {
            const pct = usagePercent(a.provider, a.name);
            return (
              <box key={a.name} paddingX={1}
                   backgroundColor={i === accountSel ? T.accent : undefined}
                   onMouseDown={() => {
                     setAccount(a.name); setActiveThread(null); setThreads([]);
                     setView("Chat"); setAccountPicker(false);
                     setStatus(`switched to ${a.name} (${a.provider})`);
                   }}>
                <text fg={i === accountSel ? T.bg : T.text}>
                  {a.name === account ? "●" : "○"} {a.name} · {a.provider} · {bar(pct, 12)} {pct}%
                  {a.provider === "muse" ? (hasLogin(a.name) ? " · logged in" : " · no login") : ""}
                </text>
              </box>
            );
          })}
          <text fg={T.muted}>a add · e edit · d remove (twice) · providers: muse claude gemini copilot gemini-browser</text>
        </box>
      )}

      {help && (
        <box position="absolute" left={Math.max(2, Math.floor(width / 2) - 40)} top={3} width={80}
             border borderColor={T.accent} backgroundColor={T.panel} flexDirection="column" paddingX={2} paddingY={1} title="Help">
          {[
            "KEYS",
            "Ctrl+A accounts (a add, e edit, d remove, Enter switch)",
            "Ctrl+L login (browser profile picker, or vendor login for pool providers)",
            "Ctrl+N new side chat, Ctrl+B sidebar, Ctrl+Y copy last reply",
            "Tab chats sidebar, j/k move, Enter open, Esc back/cancel",
            "Alt+1..7 sections (provider-aware tabs), click tabs and chats",
            "Enter send, Shift+Enter / Alt+Enter / Ctrl+J newline",
            "Ctrl+C clear input, again to quit, F1 this help",
            "",
            "COMMANDS",
            "/login, /add <provider> <name>, /account <name>, /remove <name>",
            "/rename <old> <new>, /new [title], /main, /threads, /clear",
            "/pool, /pool strategy round-robin|least-used|failover",
            "/feed /goals /ideas /tasks /mail /files (muse), /help",
            "",
            "PROVIDERS",
            "muse: personal muse.ai agent, login from browser profile",
            "gemini-browser: Gemini web, Google session from Brave/Chrome profile",
            "claude / gemini / copilot: vendor CLI pool, rotation + failover",
            "",
            "CLI",
            "origz auth list|export [--profile x], status, threads, history",
            "origz send <text>, pool status|strategy|send, add, ls, --account <name>",
          ].map((line, i) => <text key={i} fg={T.text}>{line || " "}</text>)}
        </box>
      )}
    </box>
  );
}
