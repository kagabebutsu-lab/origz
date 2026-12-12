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
    expect(version.stdout.toString()).toContain("2.0.0");
    expect(run(origzHome, ["--help"]).exitCode).toBe(0);
  });
});
