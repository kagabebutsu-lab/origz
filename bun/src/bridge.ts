import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ORIGZ_HOME = process.env.ORIGZ_HOME ?? join(homedir(), ".origz");
const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, "..", "bridge", "bridge.py");
const VENV = join(ORIGZ_HOME, "bridge-venv");

export interface Account { name: string; provider: string }
export interface Config { default: string; accounts: Account[]; workspace?: string }

export const PROVIDERS = ["muse", "claude", "gemini", "copilot", "gemini-browser", "codex"];
export function validAccountName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) && !name.includes("..");
}

function backupOnce(path: string, content: string) {
  const digest = createHash("sha256").update(content).digest("hex").slice(0, 12);
  const backup = `${path}.bak-${digest}`;
  if (!existsSync(backup)) {
    try { copyFileSync(path, backup); } catch { /* best effort */ }
  }
  return backup;
}

function sanitizeConfig(raw: any): Config | null {
  let entries: any[] = [];
  if (Array.isArray(raw?.accounts)) entries = raw.accounts;
  else if (raw?.accounts && typeof raw.accounts === "object") {
    entries = Object.entries(raw.accounts).map(([name, a]: any) => ({
      name, provider: a?.provider ?? "muse",
    }));
  } else return null;

  const seen = new Set<string>();
  const accounts: Account[] = [];
  for (const entry of entries) {
    const name = String(entry?.name ?? "");
    const provider = String(entry?.provider ?? "");
    if (!validAccountName(name) || !PROVIDERS.includes(provider) || seen.has(name)) continue;
    seen.add(name);
    accounts.push({ name, provider });
  }
  const workspace = typeof raw.workspace === "string" && raw.workspace
    ? raw.workspace : undefined;
  if (!accounts.length)
    return { default: validAccountName(String(raw.default ?? "")) ? raw.default : "muse-office", accounts: [], workspace };
  const fallback = accounts[0].name;
  return {
    default: accounts.some(a => a.name === raw.default) ? raw.default : fallback,
    accounts,
    workspace,
  };
}

export function loadConfig(): Config {
  const path = join(ORIGZ_HOME, "config.json");
  if (existsSync(path)) {
    const content = readFileSync(path, "utf8");
    try {
      const clean = sanitizeConfig(JSON.parse(content));
      if (clean) {
        // If repair changed anything, keep the original beside it.
        if (JSON.stringify(clean) !== JSON.stringify(JSON.parse(content))) backupOnce(path, content);
        return clean;
      }
      backupOnce(path, content);
    } catch {
      backupOnce(path, content);
    }
  }
  return { default: "muse-office", accounts: [] };
}

export function saveConfig(cfg: Config) {
  const clean = sanitizeConfig(cfg);
  if (!clean) throw new Error("refusing to save an invalid account config");
  mkdirSync(ORIGZ_HOME, { recursive: true, mode: 0o700 });
  const path = join(ORIGZ_HOME, "config.json");
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  try { chmodSync(path, 0o600); } catch { /* Windows */ }
}

/** Shared account mutation + validation for TUI form, slash commands, CLI. */
export function addAccount(cfg: Config, provider: string, name: string): Config {
  if (!PROVIDERS.includes(provider))
    throw new Error(`unknown provider ${provider} — valid: ${PROVIDERS.join(" ")}`);
  if (!validAccountName(name))
    throw new Error(`invalid account name "${name}" — letters, digits, . _ - only`);
  if (cfg.accounts.some(a => a.name === name))
    throw new Error(`account ${name} already exists`);
  return { ...cfg, accounts: [...cfg.accounts, { name, provider }] };
}

export function renameAccount(cfg: Config, oldName: string, newName: string): Config {
  if (!cfg.accounts.some(a => a.name === oldName))
    throw new Error(`no account ${oldName}`);
  if (!validAccountName(newName))
    throw new Error(`invalid account name "${newName}" — letters, digits, . _ - only`);
  if (cfg.accounts.some(a => a.name === newName && a.name !== oldName))
    throw new Error(`account ${newName} already exists`);
  return {
    ...cfg,
    default: cfg.default === oldName ? newName : cfg.default,
    accounts: cfg.accounts.map(a => a.name === oldName ? { ...a, name: newName } : a),
  };
}

export function accountDir(name: string): string {
  if (!validAccountName(name)) throw new Error(`invalid account name "${name}"`);
  return join(ORIGZ_HOME, "accounts", name);
}

export function renameAccountDir(oldName: string, newName: string) {
  const from = accountDir(oldName);
  const to = accountDir(newName);
  if (!existsSync(from)) return;
  if (!existsSync(to)) {
    renameSync(from, to);
    return;
  }
  // Destination may be an orphan from an earlier slot. Merge without
  // overwriting anything, then remove the old directory if it emptied.
  const merge = (src: string, dst: string) => {
    mkdirSync(dst, { recursive: true });
    for (const entry of readdirSync(src)) {
      const s = join(src, entry), d = join(dst, entry);
      if (!existsSync(d)) renameSync(s, d);
      else if (statSync(s).isDirectory() && statSync(d).isDirectory()) merge(s, d);
    }
  };
  merge(from, to);
  try { rmSync(from, { recursive: true }); } catch { /* leftovers are harmless */ }
}

export function trashAccountDir(name: string): string | null {
  const from = accountDir(name);
  if (!existsSync(from)) return null;
  const trash = join(ORIGZ_HOME, "trash");
  mkdirSync(trash, { recursive: true, mode: 0o700 });
  const dest = join(trash, `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  renameSync(from, dest);
  return dest;
}

export function hasLogin(account: string): boolean {
  if (!validAccountName(account)) return false;
  return existsSync(join(ORIGZ_HOME, "accounts", account, "muse-cookies.txt"));
}

export function loginState(account: Account): string {
  if (!validAccountName(account.name)) return "invalid";
  const dir = join(ORIGZ_HOME, "accounts", account.name);
  if (account.provider === "muse")
    return existsSync(join(dir, "muse-cookies.txt")) ? "logged in" : "no login";
  if (account.provider === "gemini-browser")
    return existsSync(join(dir, "gemini-cookies.txt")) ? "logged in" : "no login";
  if (!existsSync(dir)) return "no login";
  const markers: Record<string, string[]> = {
    claude: [".credentials.json", "credentials.json", ".claude.json"],
    gemini: [".gemini", "oauth_creds.json", "google_accounts.json"],
    copilot: ["config.json", "hosts.json", "apps.json"],
    codex: ["auth.json", "config.toml"],
  };
  const found = (markers[account.provider] ?? []).some(marker => {
    const direct = join(dir, marker);
    const nested = join(dir, ".gemini", marker);
    return existsSync(direct) || existsSync(nested);
  });
  return found ? "login saved" : "login unverified";
}

function pythonBin(): string {
  const venvPy = join(VENV, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  return existsSync(venvPy) ? venvPy : (process.env.ORIGZ_PYTHON ?? "python3");
}

async function runAsync(cmd: string[]): Promise<number> {
  const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  return proc.exited;
}

export async function ensureBridgeDeps(onStatus: (s: string) => void): Promise<void> {
  const py = pythonBin();
  if (await runAsync([py, "-c", "import curl_cffi, noise, google.protobuf, Crypto"]) === 0) return;
  onStatus("installing transport deps (one time, UI stays responsive)…");
  if (await runAsync(["python3", "-m", "venv", VENV]) !== 0)
    throw new Error("python3 -m venv failed; install Python 3.10+");
  const pip = join(VENV, process.platform === "win32" ? "Scripts/pip.exe" : "bin/pip");
  if (await runAsync([pip, "install", "-q",
    "curl_cffi>=0.17", "noiseprotocol>=0.3.1", "protobuf>=7.36.2", "pycryptodome"]) !== 0)
    throw new Error("pip install of bridge deps failed");
}

export class Bridge {
  onProgress: ((step: string) => void) | null = null;
  onPartial: ((text: string) => void) | null = null;
  private proc: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private buffer = "";

  constructor() {
    this.proc = this.start();
  }

  private start(): ChildProcess {
    const proc = spawn(pythonBin(), [BRIDGE], { stdio: ["pipe", "pipe", "inherit"] });
    proc.stdout!.setEncoding("utf8");
    proc.stdout!.on("data", (chunk: string) => {
      if (proc !== this.proc) return;
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        if (!line.trim()) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.event === "progress") { this.onProgress?.(msg.step); continue; }
        if (msg.event === "partial") { this.onPartial?.(msg.text); continue; }
        const waiter = this.pending.get(msg.id);
        if (!waiter) continue;
        this.pending.delete(msg.id);
        if (msg.ok) waiter.resolve(msg.result);
        else waiter.reject(new Error(msg.error));
      }
    });
    proc.on("exit", () => {
      if (proc !== this.proc) return;
      for (const waiter of this.pending.values())
        waiter.reject(new Error("transport bridge exited — retry"));
      this.pending.clear();
    });
    return proc;
  }

  /** Hard-cancel in-flight work and respawn a clean bridge. */
  cancelAll() {
    const old = this.proc;
    this.buffer = "";
    for (const waiter of this.pending.values()) waiter.reject(new Error("cancelled"));
    this.pending.clear();
    this.proc = this.start();
    old.kill();
  }

  call<T = any>(req: Record<string, unknown>, timeoutMs = 45_000): Promise<T> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${req.cmd} timed out after ${timeoutMs / 1000}s — press Esc and retry`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      this.proc.stdin!.write(JSON.stringify({ id, ...req }) + "\n");
    });
  }

  close() { this.proc.kill(); }
}
