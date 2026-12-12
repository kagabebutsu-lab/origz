import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ORIGZ_HOME = process.env.ORIGZ_HOME ?? join(homedir(), ".origz");
const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, "..", "bridge", "bridge.py");
const VENV = join(ORIGZ_HOME, "bridge-venv");

export interface Account { name: string; provider: string }
export interface Config { default: string; accounts: Account[] }

export function loadConfig(): Config {
  const path = join(ORIGZ_HOME, "config.json");
  if (existsSync(path)) {
    try {
      const raw = JSON.parse(readFileSync(path, "utf8"));
      // Accept both the Bun shape and the old Rust shape.
      if (Array.isArray(raw.accounts)) return raw;
      const accounts = Object.entries(raw.accounts ?? {}).map(([name, a]: any) => ({
        name, provider: a.provider ?? "muse",
      }));
      return { default: raw.default ?? accounts[0]?.name ?? "muse-office", accounts };
    } catch { /* fall through */ }
  }
  return { default: "muse-office", accounts: [{ name: "muse-office", provider: "muse" }] };
}

export function saveConfig(cfg: Config) {
  mkdirSync(ORIGZ_HOME, { recursive: true });
  writeFileSync(join(ORIGZ_HOME, "config.json"), JSON.stringify(cfg, null, 2));
}

export function hasLogin(account: string): boolean {
  return existsSync(join(ORIGZ_HOME, "accounts", account, "muse-cookies.txt"));
}

function pythonBin(): string {
  const venvPy = join(VENV, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  return existsSync(venvPy) ? venvPy : (process.env.ORIGZ_PYTHON ?? "python3");
}

/** Install bridge deps once (curl_cffi/noise/protobuf/pycryptodome). */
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
  private proc: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private buffer = "";

  constructor() {
    this.proc = spawn(pythonBin(), [BRIDGE], { stdio: ["pipe", "pipe", "inherit"] });
    this.proc.stdout!.setEncoding("utf8");
    this.proc.stdout!.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.event === "progress") { this.onProgress?.(msg.step); continue; }
        const waiter = this.pending.get(msg.id);
        if (!waiter) continue;
        this.pending.delete(msg.id);
        if (msg.ok) waiter.resolve(msg.result);
        else waiter.reject(new Error(msg.error));
      }
    });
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
