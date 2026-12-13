import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bar, parseCooldownMs, usagePercent } from "../src/pool";
import { summarize, countItems } from "../src/panel";

describe("usage percent bar", () => {
  test("bar fills proportionally", () => {
    expect(bar(0)).toBe("░".repeat(20));
    expect(bar(100)).toBe("█".repeat(20));
    expect(bar(50)).toBe("█".repeat(10) + "░".repeat(10));
  });
  test("unknown provider usage is 0%", () => {
    expect(usagePercent("nope", "nobody")).toBe(0);
  });
});

describe("bridge protocol files", () => {
  test("routes table has 400+ methods with exact path params", async () => {
    const routes = await Bun.file(new URL("../bridge/routes.json", import.meta.url)).json();
    expect(routes.length).toBeGreaterThan(400);
    const byMethod = new Map(routes.map((r: any) => [r.method, r.path]));
    expect(byMethod.get("tasks.pause")).toContain("{job_id}");
    expect(byMethod.get("api.idea-cards.execute")).toContain("{ideaCardId}");
    expect(byMethod.get("chat.mark_seen")).toContain("{thread_id}");
    expect(byMethod.get("egress.approval.decide")).toContain("{approval_id}");
  });
  test("bridge never prints cookies", async () => {
    const src = await Bun.file(new URL("../bridge/bridge.py", import.meta.url)).text();
    expect(src).not.toContain("print(cookies");
    expect(src).not.toContain("print(token");
  });
  test("gemini parser is the shipped line-based one", async () => {
    const proc = Bun.spawnSync(["python3", "-c", `
import importlib.util, json
spec = importlib.util.spec_from_file_location("bridge", "bridge/bridge.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
reply = "Halo ]] dunia [[x]]"
inner = json.dumps([None,None,None,None,[[None,[reply]]]])
frame = json.dumps([["wrb.fr",None,inner]])
assert m.parse_gemini_reply(")]}'\\n123\\n" + frame) == reply
print("ok")`], { cwd: join(import.meta.dir, "..") });
    expect(proc.stdout.toString()).toContain("ok");
  });
});

describe("account validation", () => {
  test("rejects slash and traversal names", async () => {
    const { validAccountName, PROVIDERS } = await import("../src/bridge");
    expect(validAccountName("/help")).toBe(false);
    expect(validAccountName("../../evil")).toBe(false);
    expect(validAccountName("a..b")).toBe(false);
    expect(validAccountName("claude-kantor")).toBe(true);
    expect(PROVIDERS).toContain("codex");
    expect(PROVIDERS).not.toContain("chatgpt");
  });
});

describe("panel summarize", () => {
  test("feed grouped by day flattens", () => {
    const feed = { days: [{ date: "2026-12-13", units: [
      { unit_id: "u1", title: "One", summary: "first" },
      { unit_id: "u2", title: "Two", summary: "second" },
    ] }] };
    const items = summarize(feed);
    expect(items.map(i => i.id)).toEqual(["u1", "u2"]);
    expect(countItems(feed)).toBe(2);
  });
  test("ideas sections flatten with ideaCardId", () => {
    const ideas = { sections: [{ label: "New", cards: [
      { ideaCardId: "c1", title: "Idea", description: "do it" },
    ] }] };
    expect(summarize(ideas)[0].id).toBe("c1");
  });
  test("connectors list and tasks schedule fields", () => {
    const connectors = { connectors: [{ id: "gmail", name: "Gmail", status: "connected" }] };
    expect(summarize(connectors)[0].title).toBe("Gmail");
    const tasks = { schedules: [{
      job_id: "j1", title: "Morning", cadence: "daily 07:00",
      next_run_at_utc: "2026-12-14T00:00:00Z", enabled: true,
    }] };
    const item = summarize(tasks)[0];
    expect(item.id).toBe("j1");
    expect(item.meta).toContain("daily 07:00");
    expect(item.meta).toContain("2026-12-14");
  });
});

describe("cooldown parsing", () => {
  test("session limit rests 15 minutes", () => {
    expect(parseCooldownMs("You've hit your session limit")).toBe(15 * 60_000);
  });
  test("relative reset hints win", () => {
    expect(parseCooldownMs("rate limit, try again in 2 hours")).toBe(2 * 3_600_000);
  });
  test("login errors rest a day", () => {
    expect(parseCooldownMs("not logged in")).toBe(24 * 3_600_000);
  });
});

describe("CLI in a sandbox home", () => {
  function sandbox() {
    const home = mkdtempSync(join(tmpdir(), "origz-test-"));
    const origzHome = join(home, ".origz");
    mkdirSync(origzHome, { recursive: true });
    return { home, origzHome };
  }
  function run(origzHome: string, args: string[], extraEnv: Record<string, string> = {}) {
    return Bun.spawnSync(["bun", join(import.meta.dir, "../src/main.tsx"), ...args], {
      env: { ...process.env, ORIGZ_HOME: origzHome, ...extraEnv },
    });
  }

  test("add validates provider, name, duplicates", () => {
    const { origzHome } = sandbox();
    expect(run(origzHome, ["add", "chatgpt", "gpt1"]).exitCode).toBe(2);
    expect(run(origzHome, ["add", "claude", "/help"]).exitCode).toBe(2);
    expect(run(origzHome, ["add", "claude", "../../evil"]).exitCode).toBe(2);
    expect(run(origzHome, ["add", "codex", "codex-main"]).exitCode).toBe(0);
    expect(run(origzHome, ["add", "claude", "codex-main"]).exitCode).toBe(1);
    const cfg = JSON.parse(readFileSync(join(origzHome, "config.json"), "utf8"));
    expect(cfg.accounts).toEqual([{ name: "codex-main", provider: "codex" }]);
  });

  test("corrupt config is backed up, not silently lost", () => {
    const { origzHome } = sandbox();
    writeFileSync(join(origzHome, "config.json"), "{not json");
    expect(run(origzHome, ["add", "muse", "muse-office"]).exitCode).toBe(0);
    const { readdirSync } = require("node:fs");
    expect(readdirSync(origzHome).some((f: string) => f.includes(".bak-"))).toBe(true);
  });

  test("rename moves the account folder, rm trashes it", () => {
    const { origzHome } = sandbox();
    run(origzHome, ["add", "muse", "old-name"]);
    mkdirSync(join(origzHome, "accounts/old-name"), { recursive: true });
    writeFileSync(join(origzHome, "accounts/old-name/muse-cookies.txt"), "x");
    expect(run(origzHome, ["rename", "old-name", "new-name"]).exitCode).toBe(0);
    expect(existsSync(join(origzHome, "accounts/new-name/muse-cookies.txt"))).toBe(true);
    expect(run(origzHome, ["rm", "new-name"]).exitCode).toBe(0);
    expect(existsSync(join(origzHome, "accounts/new-name"))).toBe(false);
    const { readdirSync } = require("node:fs");
    expect(readdirSync(join(origzHome, "trash")).length).toBe(1);
  });

  test("pool failover: session limit moves to next account with context", () => {
    const { home, origzHome } = sandbox();
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    // Fake claude: account A always session-limited, B answers and
    // echoes whether it received conversation context.
    writeFileSync(join(bin, "claude"), `#!/bin/sh
case "$CLAUDE_CONFIG_DIR" in
  *claude-a*) echo "You've hit your session limit"; exit 0 ;;
  *) echo "answer from B: $2" ;;
esac
`);
    chmodSync(join(bin, "claude"), 0o755);
    const env = { PATH: `${bin}:${process.env.PATH}` };
    run(origzHome, ["add", "claude", "claude-a"], env);
    run(origzHome, ["add", "claude", "claude-b"], env);
    const first = run(origzHome, ["pool", "send", "claude", "hello"], env);
    expect(first.exitCode).toBe(0);
    expect(first.stdout.toString()).toContain("[claude-b]");
    const second = run(origzHome, ["pool", "send", "claude", "again"], env);
    expect(second.stdout.toString()).toContain("you: hello");
    const pool = JSON.parse(readFileSync(join(origzHome, "pool.json"), "utf8"));
    expect(pool.usage["claude-a"].cooldownUntil).toBeGreaterThan(Date.now() + 10 * 60_000);
    expect(pool.usage["claude-b"].sends).toBe(2);
  });

  test("pool strategy validates", () => {
    const { origzHome } = sandbox();
    expect(run(origzHome, ["pool", "strategy", "ngawur"]).exitCode).toBe(2);
    expect(run(origzHome, ["pool", "strategy", "least-used"]).exitCode).toBe(0);
  });

  test("--version and --help exit 0", () => {
    const { origzHome } = sandbox();
    const version = run(origzHome, ["--version"]);
    expect(version.exitCode).toBe(0);
    expect(version.stdout.toString()).toContain("2.3.0");
    expect(run(origzHome, ["--help"]).exitCode).toBe(0);
  });
});

describe("addAccount / renameAccount shared validation", () => {
  test("adds, rejects duplicates and bad names without mutating", async () => {
    const { addAccount, renameAccount } = await import("../src/bridge");
    const cfg = { default: "a", accounts: [{ name: "a", provider: "muse" }] };
    const next = addAccount(cfg, "codex", "jedek-1");
    expect(next.accounts.length).toBe(2);
    expect(cfg.accounts.length).toBe(1);
    expect(() => addAccount(next, "claude", "jedek-1")).toThrow("already exists");
    expect(() => addAccount(next, "claude", "/help")).toThrow("invalid");
    expect(() => addAccount(next, "chatgpt", "gpt")).toThrow("unknown provider");
    const renamed = renameAccount(next, "jedek-1", "quota-2");
    expect(renamed.accounts[1].name).toBe("quota-2");
    expect(() => renameAccount(next, "jedek-1", "a")).toThrow("already exists");
  });
});

describe("gemini tokens and streaming frames", () => {
  test("extracts at/bl/f.sid and parses partial frames", async () => {
    const proc = Bun.spawnSync(["python3", "-c", `
import importlib.util, json
spec = importlib.util.spec_from_file_location("bridge", "bridge/bridge.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
html = '{"SNlM0e":"at1","cfb2h":"bl1","FdrFJe":"sid1"}'
tokens = m.extract_gemini_tokens(html)
assert tokens == {"at": "at1", "bl": "bl1", "f_sid": "sid1", "language": "en"}, tokens
for partial in ["Hel", "Hello ]] world"]:
    inner = json.dumps([None,None,None,None,[[None,[partial]]]])
    frame = json.dumps([["wrb.fr",None,inner]])
    assert m.parse_gemini_frame(frame) == partial
assert "hunter2" not in m._sanitize("SID=hunter2; x=1")
payload = json.loads(m.build_gemini_payload("halo", "UUID-1"))
inner = json.loads(payload[1])
assert len(inner) == 81 and inner[0][0] == "halo"
assert inner[59] == "UUID-1" and inner[7] == 1 and inner[17] == [[0]]
assert inner[2] == ["", "", "", None, None, None, None, None, None, ""]
auth = m.sapisidhash("SAPISID=abc123; SID=x")
assert auth.startswith("SAPISIDHASH ") and "_" in auth
assert m.sapisidhash("SID=x") is None
print("ok")`], { cwd: join(import.meta.dir, "..") });
    expect(proc.stdout.toString()).toContain("ok");
  });
});

describe("context cap", () => {
  test("contextual prompt stays within budget after many turns", async () => {
    const { contextualPrompt, saveContext, CONTEXT_CHAR_LIMIT } = await import("../src/pool");
    const home = mkdtempSync(join(tmpdir(), "origz-ctx-"));
    // saveContext writes under ORIGZ_HOME from process env; use a
    // subprocess so the cap is tested against the shipped code path.
    const proc = Bun.spawnSync(["bun", "-e", `
      const { saveContext, contextualPrompt, CONTEXT_CHAR_LIMIT } = await import("./src/pool.ts");
      const msgs = [];
      for (let i = 0; i < 40; i++) msgs.push({ role: "you", text: "x".repeat(1000) + i });
      saveContext("ctx-test", msgs);
      const prompt = contextualPrompt("ctx-test", "final question");
      if (prompt.length > CONTEXT_CHAR_LIMIT + 100) throw new Error("too long " + prompt.length);
      if (!prompt.endsWith("you: final question")) throw new Error("missing prompt");
      console.log("ok", prompt.length);
    `], { cwd: join(import.meta.dir, ".."), env: { ...process.env, ORIGZ_HOME: home } });
    expect(proc.stdout.toString()).toContain("ok");
    expect(CONTEXT_CHAR_LIMIT).toBe(12000);
    expect(typeof contextualPrompt).toBe("function");
    expect(typeof saveContext).toBe("function");
  });
});

describe("agentic workspace tools", () => {
  test("read/list/search/write stay inside workspace", async () => {
    const { executeTool, parseToolCall, resolveInWorkspace } = await import("../src/workspace");
    const root = mkdtempSync(join(tmpdir(), "origz-ws-"));
    writeFileSync(join(root, "hello.txt"), "halo dunia\nbaris kedua");
    expect(await executeTool(root, { tool: "read", path: "hello.txt" })).toContain("halo");
    expect(await executeTool(root, { tool: "list", path: "." })).toContain("hello.txt");
    expect(await executeTool(root, { tool: "search", query: "kedua" })).toContain("hello.txt:2");
    await executeTool(root, { tool: "write", path: "sub/new.txt", content: "baru" });
    expect(readFileSync(join(root, "sub/new.txt"), "utf8")).toBe("baru");
    expect(() => resolveInWorkspace(root, "../escape.txt")).toThrow("escapes");
    const call = parseToolCall('```origz-tool\n{"tool":"read","path":"hello.txt"}\n```');
    expect(call?.tool).toBe("read");
    expect(parseToolCall("jawaban biasa")).toBeNull();
  });
});
