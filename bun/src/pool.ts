import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ORIGZ_HOME, accountDir, loadConfig, type Account } from "./bridge";

export type Strategy = "round-robin" | "least-used" | "failover";
export const STRATEGIES: Strategy[] = ["round-robin", "least-used", "failover"];
interface Usage { sends: number; failures: number; cooldownUntil: number; lastUsed: number; needsLogin?: boolean }
interface PoolState {
  strategy: Strategy;
  cursor: Record<string, number>;
  usage: Record<string, Usage>;
}

const STATE_PATH = join(ORIGZ_HOME, "pool.json");

export function loadPool(): PoolState {
  if (existsSync(STATE_PATH)) {
    try {
      const raw = JSON.parse(readFileSync(STATE_PATH, "utf8"));
      return {
        strategy: STRATEGIES.includes(raw.strategy) ? raw.strategy : "round-robin",
        cursor: raw.cursor ?? {},
        usage: raw.usage ?? {},
      };
    } catch { /* fresh */ }
  }
  return { strategy: "round-robin", cursor: {}, usage: {} };
}

export function savePool(state: PoolState) {
  mkdirSync(ORIGZ_HOME, { recursive: true, mode: 0o700 });
  const tmp = `${STATE_PATH}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, STATE_PATH);
}

/** Reload-then-mutate so concurrent sends cannot lose each other's counts. */
function updatePool(mutator: (state: PoolState) => void): PoolState {
  const state = loadPool();
  mutator(state);
  savePool(state);
  return state;
}

export const POOL_PROVIDERS = ["claude", "gemini", "copilot", "gemini-browser", "codex"] as const;

export function poolAccounts(provider: string): Account[] {
  return loadConfig().accounts.filter(a => a.provider === provider);
}

function usageOf(state: PoolState, name: string): Usage {
  return state.usage[name] ??= { sends: 0, failures: 0, cooldownUntil: 0, lastUsed: 0 };
}

export interface PoolOptions {
  workspace?: string;
  /** Try this account first, then the rest of the pool. */
  preferred?: string;
  /** Only ever use this account. */
  pinned?: string;
  /** Ignore cooldown / needs-login marks (doctor probe, explicit retry). */
  force?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function normalizeOptions(options?: string | PoolOptions): PoolOptions {
  return typeof options === "string" ? { pinned: options } : (options ?? {});
}

/** Order accounts for the next send according to the pool strategy. */
export function orderAccounts(provider: string, state: PoolState, options: PoolOptions = {}): Account[] {
  let accounts = poolAccounts(provider);
  if (options.pinned) accounts = accounts.filter(a => a.name === options.pinned);
  const now = Date.now();
  const ready = accounts.filter(a => {
    const u = usageOf(state, a.name);
    return options.force || (u.cooldownUntil <= now && !u.needsLogin);
  });
  let ordered: Account[];
  if (state.strategy === "least-used") {
    ordered = [...ready].sort((a, b) => usageOf(state, a.name).sends - usageOf(state, b.name).sends);
  } else if (state.strategy === "round-robin" && ready.length && !options.preferred && !options.pinned) {
    const start = (state.cursor[provider] ?? 0) % ready.length;
    ordered = [...ready.slice(start), ...ready.slice(0, start)];
    state.cursor[provider] = start + 1;
  } else {
    ordered = ready;
  }
  if (options.preferred) {
    const first = ordered.filter(a => a.name === options.preferred);
    ordered = [...first, ...ordered.filter(a => a.name !== options.preferred)];
  }
  return ordered;
}

export const RATE_LIMIT = /rate.?limit|quota|429|too many requests|usage limit|exhausted|session limit|hit your .*limit|limit reached|resource_exhausted/i;
export const LOGIN_REQUIRED = /not logged in|please log ?in|login required|unauthorized|authentication (failed|required)|invalid api key|no credentials|sign in/i;

/** Vendor reset hints: "try again in 2 hours", "resets at 2026-…", etc. */
export function parseCooldownMs(message: string, now = Date.now()): number {
  const rel = message.match(/(?:try again|retry|reset(?:s)?|available again)(?: in)?\s+(\d+)\s*(second|minute|hour|day)s?/i);
  if (rel) {
    const unit = { second: 1_000, minute: 60_000, hour: 3_600_000, day: 86_400_000 }[rel[2].toLowerCase()]!;
    return Math.min(Number(rel[1]) * unit, 7 * 86_400_000);
  }
  const iso = message.match(/\b20\d\d-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:?\d\d)?\b/);
  if (iso) {
    const at = Date.parse(iso[0].replace(" ", "T"));
    if (!Number.isNaN(at) && at > now) return Math.min(at - now, 7 * 86_400_000);
  }
  if (RATE_LIMIT.test(message)) return 15 * 60_000;
  if (LOGIN_REQUIRED.test(message)) return 24 * 3_600_000;
  return 60_000;
}

export function scrubEnv(env: Record<string, string | undefined>) {
  for (const key of [
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
    "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
    "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN",
    "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN",
    "META_API_KEY",
  ]) delete env[key];
  return env;
}

function providerCommand(provider: string, account: string, prompt: string, workspace?: string) {
  const dir = accountDir(account);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = scrubEnv({ ...process.env });
  switch (provider) {
    case "claude":
      env.CLAUDE_CONFIG_DIR = dir;
      return { cmd: ["claude", "-p", prompt], env };
    case "gemini":
      env.GEMINI_HOME = dir;
      env.HOME = dir;
      return { cmd: ["gemini", "-p", prompt], env };
    case "codex": {
      env.CODEX_HOME = dir;
      const out = join(dir, ".last-message.txt");
      return {
        cmd: ["codex", "exec", "--skip-git-repo-check", "--sandbox",
          workspace ? "workspace-write" : "read-only",
          "--color", "never", "-o", out, prompt],
        env, outFile: out,
      };
    }
    case "gemini-browser":
      throw new Error("gemini-browser sends go through the bridge, not the pool CLI");
    case "copilot":
      env.COPILOT_HOME = dir;
      return { cmd: ["copilot", "-p", prompt], env };
    default:
      throw new Error(`unknown pool provider ${provider} — valid: ${POOL_PROVIDERS.join(" ")}`);
  }
}

async function runProvider(provider: string, account: string, prompt: string, options: PoolOptions): Promise<string> {
  const { cmd, env, outFile } = providerCommand(provider, account, prompt, options.workspace) as any;
  if (options.signal?.aborted) throw new Error("cancelled");
  const proc = Bun.spawn(cmd, { env, cwd: options.workspace, stdout: "pipe", stderr: "pipe" });
  const onAbort = () => { try { proc.kill(); } catch { /* already gone */ } };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } },
    options.timeoutMs ?? 300_000);
  try {
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    if (options.signal?.aborted) throw new Error("cancelled");
    let text = out.trim();
    if (outFile && existsSync(outFile)) {
      const last = readFileSync(outFile, "utf8").trim();
      if (last) text = last;
    }
    if (!text) text = err.trim();
    if (code !== 0) throw new Error(text || `${cmd[0]} exited ${code} — is the ${provider} CLI installed and logged in?`);
    if (RATE_LIMIT.test(text) && text.length < 300) throw new Error(text);
    if (LOGIN_REQUIRED.test(text) && text.length < 300) throw new Error(text);
    return text || "(empty reply)";
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export interface PoolResult { account: string; text: string; tried: string[] }

const contextFile = (account: string) => join(accountDir(account), "pool-context.json");
export interface ContextMsg { role: string; text: string }
export function loadContext(account: string): ContextMsg[] {
  try { return JSON.parse(readFileSync(contextFile(account), "utf8")); } catch { return []; }
}
export function saveContext(account: string, msgs: ContextMsg[]) {
  mkdirSync(accountDir(account), { recursive: true, mode: 0o700 });
  const path = contextFile(account);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(msgs.slice(-40), null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}
export function appendContext(account: string, prompt: string, reply: string) {
  saveContext(account, [...loadContext(account),
    { role: "you", text: prompt }, { role: account, text: reply }]);
}
export const CONTEXT_CHAR_LIMIT = 12_000;
export function contextualPrompt(account: string, prompt: string): string {
  const history = loadContext(account);
  if (!history.length) return prompt;
  // Keep the most recent turns within a hard character budget so the
  // prompt cannot grow without bound (Gemini web rejects huge f.req).
  const lines: string[] = [];
  let budget = CONTEXT_CHAR_LIMIT - prompt.length - 16;
  for (const m of [...history].reverse()) {
    const line = `${m.role}: ${m.text.slice(0, 2_000)}`;
    if (line.length > budget) break;
    lines.unshift(line);
    budget -= line.length + 2;
  }
  return lines.length ? lines.join("\n\n") + `\n\nyou: ${prompt}` : prompt;
}

/** Send through the pool: rotate, fail over on rate limit/error, cool down. */
export async function poolSend(provider: string, prompt: string, rawOptions?: string | PoolOptions): Promise<PoolResult> {
  const options = normalizeOptions(rawOptions);
  if (!(POOL_PROVIDERS as readonly string[]).includes(provider))
    throw new Error(`unknown pool provider ${provider} — valid: ${POOL_PROVIDERS.join(" ")}`);
  const all = poolAccounts(provider);
  if (!all.length)
    throw new Error(`no ${provider} accounts in pool — /add ${provider} <name>, then Ctrl+L to log in`);
  if (options.pinned && !all.some(a => a.name === options.pinned))
    throw new Error(`no ${provider} account named ${options.pinned}`);

  // Persist cursor advance immediately; order from a fresh snapshot.
  let ordered: Account[] = [];
  updatePool(state => { ordered = orderAccounts(provider, state, options); });
  if (!ordered.length) {
    const state = loadPool();
    const soonest = Math.min(...all.map(a => usageOf(state, a.name).cooldownUntil || Infinity));
    const needsLogin = all.filter(a => usageOf(state, a.name).needsLogin).map(a => a.name);
    const hint = needsLogin.length
      ? `needs login: ${needsLogin.join(", ")} (Ctrl+L)`
      : `earliest retry in ${Math.max(1, Math.ceil((soonest - Date.now()) / 60_000))}m`;
    throw new Error(`all ${provider} accounts are cooling down — ${hint}`);
  }

  const tried: string[] = [];
  let lastError: Error | null = null;
  for (const account of ordered) {
    if (options.signal?.aborted) throw new Error("cancelled");
    tried.push(account.name);
    try {
      const text = await runProvider(provider, account.name,
        contextualPrompt(account.name, prompt), options);
      appendContext(account.name, prompt, text);
      updatePool(state => {
        const u = usageOf(state, account.name);
        u.sends++; u.lastUsed = Date.now(); u.cooldownUntil = 0; u.needsLogin = false;
      });
      return { account: account.name, text, tried };
    } catch (e: any) {
      if (e.message === "cancelled") throw e;
      lastError = e;
      updatePool(state => {
        const u = usageOf(state, account.name);
        u.failures++;
        u.needsLogin = LOGIN_REQUIRED.test(e.message);
        u.cooldownUntil = Date.now() + parseCooldownMs(e.message);
      });
    }
  }
  throw new Error(`all ${provider} pool accounts failed (${tried.join(", ")}): ${lastError?.message}`);
}

/** Share of this provider's recorded sends — not vendor quota. */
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
      const login = u.needsLogin ? " · needs login" : "";
      const pct = usagePercent(provider, a.name);
      lines.push(`${provider} · ${a.name} · ${bar(pct)} ${pct}% of sends · sends ${u.sends} · failures ${u.failures}${cool}${login}`);
    }
  }
  return lines;
}

export function usageLines(): string[] {
  const state = loadPool();
  const lines = ["Recorded sends per account (share of pool sends, not vendor quota):"];
  for (const provider of POOL_PROVIDERS) {
    for (const a of poolAccounts(provider)) {
      const u = usageOf(state, a.name);
      const pct = usagePercent(provider, a.name);
      lines.push(`${provider} · ${a.name} · ${bar(pct)} ${pct}% · sends ${u.sends} · failures ${u.failures} · context ${loadContext(a.name).length} messages`);
    }
  }
  if (lines.length === 1) lines.push("(no pool accounts yet)");
  return lines;
}

/** Fail over across platforms when every account of one provider is out. */
export async function poolSendAll(provider: string, prompt: string, rawOptions?: string | PoolOptions): Promise<PoolResult> {
  const options = normalizeOptions(rawOptions);
  try {
    return await poolSend(provider, prompt, options);
  } catch (e: any) {
    if (options.pinned || e.message === "cancelled") throw e;
    for (const next of POOL_PROVIDERS) {
      if (next === provider || next === "gemini-browser") continue;
      if (!poolAccounts(next).length) continue;
      try { return await poolSend(next, prompt, { signal: options.signal, timeoutMs: options.timeoutMs }); }
      catch (nextError: any) {
        if (nextError.message === "cancelled") throw nextError;
      }
    }
    throw e;
  }
}
