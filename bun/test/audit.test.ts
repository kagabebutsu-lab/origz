import { describe, expect, test } from "bun:test";
import { bar, usagePercent } from "../src/pool";

// summarize/markdown are UI-internal; audit the pure logic that ships.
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
  test("routes table has 400+ methods", async () => {
    const routes = await Bun.file(new URL("../bridge/routes.json", import.meta.url)).json();
    expect(routes.length).toBeGreaterThan(400);
    const methods = new Set(routes.map((r: any) => r.method));
    for (const m of ["chat.stream", "chat.history", "sessions.list", "feed.list"])
      expect(methods.has(m)).toBe(true);
  });
  test("bridge never prints cookies", async () => {
    const src = await Bun.file(new URL("../bridge/bridge.py", import.meta.url)).text();
    expect(src).not.toContain("print(cookies");
    expect(src).not.toContain("print(token");
  });
});
