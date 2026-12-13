import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export interface ToolCall {
  tool: "list" | "read" | "search" | "write" | "run";
  path?: string;
  query?: string;
  content?: string;
  command?: string;
}

const SKIP = new Set(["node_modules", ".git", "dist", "build", ".next", "__pycache__", ".venv"]);

export function resolveInWorkspace(workspace: string, path = "."): string {
  const root = resolve(workspace);
  const target = resolve(root, path);
  if (target !== root && !target.startsWith(root + sep))
    throw new Error(`path escapes workspace: ${path}`);
  return target;
}

export function workspaceTree(workspace: string, maxEntries = 200): string {
  const root = resolve(workspace);
  if (!existsSync(root)) return "(workspace does not exist)";
  const lines: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (lines.length >= maxEntries || depth > 4) return;
    let entries: string[] = [];
    try { entries = readdirSync(dir).sort(); } catch { return; }
    for (const name of entries) {
      if (SKIP.has(name) || lines.length >= maxEntries) continue;
      const full = join(dir, name);
      let isDir = false;
      try { isDir = statSync(full).isDirectory(); } catch { continue; }
      lines.push(`${"  ".repeat(depth)}${name}${isDir ? "/" : ""}`);
      if (isDir) walk(full, depth + 1);
    }
  };
  walk(root, 0);
  return lines.join("\n") || "(empty)";
}

export function parseToolCall(text: string): ToolCall | null {
  const match = /```origz-tool\s*\n([\s\S]*?)```/.exec(text);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]);
    if (["list", "read", "search", "write", "run"].includes(parsed.tool))
      return parsed as ToolCall;
  } catch { /* not a tool call */ }
  return null;
}

export function toolInstructions(workspace: string): string {
  return [
    `You are the reasoning engine inside origz, a local agent host. The host`,
    `executes tools on the user's machine in this project folder: ${workspace}`,
    "You DO have access through the host. Never claim you cannot access files.",
    "Project tree:",
    workspaceTree(workspace),
    "",
    "To use a local tool, reply with exactly one fenced block and nothing else.",
    "The host runs it and sends you the result in the next message.",
    "```origz-tool",
    '{"tool":"read","path":"src/index.ts"}',
    "```",
    'Tools: {"tool":"list","path":"."} · {"tool":"read","path":"file"} ·',
    '{"tool":"search","query":"text"} · {"tool":"write","path":"file","content":"..."} ·',
    '{"tool":"run","command":"bun test"}',
    "You will receive the tool result and can call another tool or answer.",
    "Read files before editing them. Paths are relative to the project folder.",
  ].join("\n");
}

export async function executeTool(workspace: string, call: ToolCall): Promise<string> {
  const root = resolve(workspace);
  if (call.tool === "list") {
    const dir = resolveInWorkspace(root, call.path ?? ".");
    return workspaceTree(dir);
  }
  if (call.tool === "read") {
    const file = resolveInWorkspace(root, call.path ?? "");
    const content = readFileSync(file, "utf8");
    return content.length > 30_000
      ? content.slice(0, 30_000) + `\n…[truncated, ${content.length} chars total]`
      : content;
  }
  if (call.tool === "search") {
    const query = call.query ?? "";
    const hits: string[] = [];
    const walk = (dir: string) => {
      if (hits.length >= 50) return;
      let entries: string[] = [];
      try { entries = readdirSync(dir); } catch { return; }
      for (const name of entries) {
        if (SKIP.has(name) || hits.length >= 50) continue;
        const full = join(dir, name);
        let stat;
        try { stat = statSync(full); } catch { continue; }
        if (stat.isDirectory()) walk(full);
        else if (stat.size < 1_000_000) {
          try {
            const lines = readFileSync(full, "utf8").split("\n");
            lines.forEach((line, i) => {
              if (line.includes(query) && hits.length < 50)
                hits.push(`${relative(root, full)}:${i + 1}: ${line.trim().slice(0, 160)}`);
            });
          } catch { /* binary */ }
        }
      }
    };
    walk(root);
    return hits.join("\n") || "(no matches)";
  }
  if (call.tool === "write") {
    const file = resolveInWorkspace(root, call.path ?? "");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, call.content ?? "");
    return `wrote ${relative(root, file)} (${(call.content ?? "").length} chars)`;
  }
  if (call.tool === "run") {
    const proc = Bun.spawn(["sh", "-c", call.command ?? ""], {
      cwd: root, stdout: "pipe", stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), 120_000);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    return `exit ${code}\n${out}${err}`.slice(0, 20_000);
  }
  throw new Error(`unknown tool ${call.tool}`);
}

/** Host-side retrieval: origz reads the project itself and injects the
 * relevant file contents, so even a model that refuses tool protocols
 * answers from the real folder. */
export function workspaceContext(workspace: string, task: string): string {
  const root = resolve(workspace);
  const words = [...new Set(task.toLowerCase().split(/[^a-z0-9._-]+/)
    .filter(w => w.length >= 3))];
  const files: string[] = [];
  const walk = (dir: string) => {
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      if (SKIP.has(name)) continue;
      const full = join(dir, name);
      let stat;
      try { stat = statSync(full); } catch { continue; }
      if (stat.isDirectory()) walk(full);
      else if (stat.size < 200_000) files.push(full);
    }
  };
  walk(root);
  const scored = files.map(file => {
    const rel = relative(root, file).toLowerCase();
    let score = words.filter(w => rel.includes(w)).length * 3;
    if (/readme|package\.json|main\.|index\./.test(rel)) score += 1;
    return { file, rel, score };
  }).sort((a, b) => b.score - a.score);
  const parts = [
    `Local project folder: ${workspace}`,
    "Project tree:",
    workspaceTree(workspace),
    "",
    "File contents read by the host (origz) from that folder:",
  ];
  let budget = 24_000;
  for (const { file, rel, score } of scored) {
    if (budget <= 0) break;
    if (score === 0 && parts.length > 8) continue;
    try {
      const content = readFileSync(file, "utf8");
      if (content.includes("\0")) continue;
      const slice = content.slice(0, Math.min(6_000, budget));
      parts.push(`\n--- ${rel} ---\n${slice}`);
      budget -= slice.length;
    } catch { /* unreadable */ }
  }
  return parts.join("\n");
}
