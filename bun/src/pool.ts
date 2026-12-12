import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ORIGZ_HOME, loadConfig, type Account } from "./bridge";

export type Strategy = "round-robin" | "least-used" | "failover";
interface PoolState {
  strategy: Strategy;
  cursor: Record<string, number>;
  usage: Record<string, { sends: number; failures: number; cooldownUntil: number; lastUsed: number }>;
}

const STATE_PATH = join(ORIGZ_HOME, "pool.json");

export function loadPool(): PoolState {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, "utf8")); } catch { /* fresh */ }
  }
  return { strategy: "round-robin", cursor: {}, usage: {} };
}

export function savePool(state: PoolState) {
  mkdirSync(ORIGZ_HOME, { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

export const POOL_PROVIDERS = ["claude", "gemini", "copilot", "gemini-browser"] as const;

export function poolAccounts(provider: string): Account[] {
  return loadConfig().accounts.filter(a => a.provider === provider);
}

function usageOf(state: PoolState, name: string) {
  return state.usage[name] ??= { sends: 0, failures: 0, cooldownUntil: 0, lastUsed: 0 };
}

/** Order accounts for the next send according to the pool strategy. */
export function orderAccounts(provider: string, state: PoolState): Account[] {
  const accounts = poolAccounts(provider);
  const now = Date.now();
  const ready = accounts.filter(a => usageOf(state, a.name).cooldownUntil <= now);
  const cooling = accounts.filter(a => usageOf(state, a.name).cooldownUntil > now);
  let ordered: Account[];
  if (state.strategy === "least-used") {
    ordered = [...ready].sort((a, b) =>
      usageOf(state, a.name).sends - usageOf(state, b.name).sends);
  } else if (state.strategy === "round-robin" && ready.length) {
    const start = (state.cursor[provider] ?? 0) % ready.length;
    ordered = [...ready.slice(start), ...ready.slice(0, start)];
    state.cursor[provider] = start + 1;
  } else {
    ordered = ready;
  }
  return [...ordered, ...cooling];
}

const RATE_LIMIT = /rate.?limit|quota|429|too many requests|usage limit|exhausted/i;

function providerCommand(provider: string, account: string, prompt: string) {
  const dir = join(ORIGZ_HOME, "accounts", account);
  mkdirSync(dir, { recursive: true });
  const env = { ...process.env };
  switch (provider) {
    case "claude":
      env.CLAUDE_CONFIG_DIR = dir;
      return { cmd: ["claude", "-p", prompt], env };
    case "gemini":
      env.GEMINI_HOME = dir;
      env.HOME = dir;
      return { cmd: ["gemini", "-p", prompt], env };
    case "gemini-browser":
      // Gemini in the browser: open gemini.google.com in the account's
      // browser profile (folder name stored in the account dir marker).
      return { cmd: ["open", "-a", "Brave Browser", "--args",
                     `--profile-directory=${account}`, "https://gemini.google.com/app"], env };
    case "copilot":
      env.COPILOT_HOME = dir;
      delete env.GH_TOKEN; delete env.GITHUB_TOKEN;
      return { cmd: ["copilot", "-p", prompt, "--allow-all-tools"], env };
    default:
      throw new Error(`unknown pool provider ${provider}`);
  }
}

async function runProvider(provider: string, account: string, prompt: string): Promise<string> {
  const { cmd, env } = providerCommand(provider, account, prompt);
  const proc = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), 300_000);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  clearTimeout(timer);
  const text = out.trim() || err.trim();
  if (code !== 0) throw new Error(text || `${cmd[0]} exited ${code}`);
  return text || "(empty reply)";
}

export interface PoolResult { account: string; text: string; tried: string[] }

/** Send through the pool: rotate, fail over on rate limit/error, cool down. */
export async function poolSend(provider: string, prompt: string): Promise<PoolResult> {
  const state = loadPool();
  const ordered = orderAccounts(provider, state);
  if (!ordered.length)
    throw new Error(`no ${provider} accounts in pool — /add ${provider} <name>, then login once with that CLI`);
  const tried: string[] = [];
  let lastError: Error | null = null;
  for (const account of ordered) {
    tried.push(account.name);
    const usage = usageOf(state, account.name);
    try {
      const text = await runProvider(provider, account.name, prompt);
      usage.sends++; usage.lastUsed = Date.now(); usage.cooldownUntil = 0;
      savePool(state);
      return { account: account.name, text, tried };
    } catch (e: any) {
      lastError = e;
      usage.failures++;
      // Rate-limited accounts rest 15 minutes; other errors 1 minute.
      usage.cooldownUntil = Date.now() + (RATE_LIMIT.test(e.message) ? 15 : 1) * 60_000;
      savePool(state);
    }
  }
  throw new Error(`all ${provider} pool accounts failed (${tried.join(", ")}): ${lastError?.message}`);
}

export function usagePercent(provider: string, name: string): number {
  const state = loadPool();
  const total = poolAccounts(provider)
    .reduce((sum, a) => sum + usageOf(state, a.name).sends, 0);
  if (!total) return 0;
  return Math.round((usageOf(state, name).sends / total) * 100);
}

export function bar(percent: number, width = 20): string {
  const filled = Math.round((percent / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

export function poolStatus(): string[] {
  const state = loadPool();
  const lines = [`strategy: ${state.strategy} (/pool strategy round-robin|least-used|failover)`];
  for (const provider of POOL_PROVIDERS) {
    const accounts = poolAccounts(provider);
    if (!accounts.length) { lines.push(`${provider}: (no accounts — /add ${provider} <name>)`); continue; }
    for (const a of accounts) {
      const u = usageOf(state, a.name);
      const cool = u.cooldownUntil > Date.now()
        ? ` · cooldown ${Math.ceil((u.cooldownUntil - Date.now()) / 60000)}m` : "";
      const pct = usagePercent(provider, a.name);
      lines.push(`${provider} · ${a.name} · ${bar(pct)} ${pct}% · sends ${u.sends} · failures ${u.failures}${cool}`);
    }
  }
  return lines;
}
