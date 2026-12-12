export interface PanelItem { title: string; meta: string; body: string; id?: string }

export function pick(obj: any, keys: string[]): string {
  for (const k of keys) {
    const v = obj?.[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" || typeof v === "boolean") return String(v);
  }
  return "";
}

export function findList(value: any, depth = 0): any[] | null {
  if (Array.isArray(value)) return value.length && typeof value[0] === "object" ? value : null;
  if (!value || typeof value !== "object" || depth > 4) return null;
  for (const key of ["units", "goals", "cards", "ideas", "schedules", "tasks", "jobs",
    "threads", "messages", "sessions", "spaces", "connectors", "approvals", "requests",
    "items", "entries", "files", "results", "hits", "data", "days", "sections", "groups"]) {
    const found = findList(value[key], depth + 1);
    if (found) return found;
  }
  for (const v of Object.values(value)) {
    const found = findList(v, depth + 1);
    if (found) return found;
  }
  return null;
}

function flattenItems(list: any[]): any[] {
  const out: any[] = [];
  for (const item of list) {
    const nested = findList(item?.units ?? item?.cards ?? item?.items ?? item?.sections ?? item?.entries);
    if (nested && !pick(item, ["id", "unit_id", "ideaCardId", "job_id", "path"]))
      out.push(...flattenItems(nested));
    else out.push(item);
  }
  return out;
}

function detailBody(value: any): string {
  if (!value || typeof value !== "object") return String(value ?? "");
  const lines: string[] = [];
  for (const [key, v] of Object.entries(value)) {
    if (v === null || v === undefined || v === "") continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean")
      lines.push(`**${key}:** ${String(v).slice(0, 500)}`);
    else if (Array.isArray(v) && v.every(x => typeof x !== "object"))
      lines.push(`**${key}:** ${v.join(", ").slice(0, 500)}`);
    if (lines.length >= 24) break;
  }
  return lines.join("\n");
}

export function summarize(value: any): PanelItem[] {
  const rawList = findList(value);
  const list = rawList ? flattenItems(rawList) : null;
  if (!Array.isArray(list)) {
    const nested = value?.unit ?? value?.card ?? value?.goal ?? value?.idea ?? value;
    const title = pick(nested, ["title", "name", "subject", "headline", "label", "path"]) || "Nothing here yet.";
    return [{
      id: pick(nested, ["id", "unit_id", "goal_id", "card_id", "ideaCardId", "job_id", "thread_id", "approval_id", "path"]) || undefined,
      title,
      meta: pick(nested, ["status", "state", "kind", "type", "source", "cadence"]),
      body: pick(nested, ["summary", "snippet", "description", "body", "text", "preview", "detail", "prompt"]) || detailBody(nested),
    }];
  }
  if (!list.length) return [{ title: "(empty)", meta: "", body: "No items returned." }];
  return list.slice(0, 100).map((item: any) => {
    const nested = item.unit ?? item.card ?? item.goal ?? item.idea ?? item.task ?? item.job ?? item;
    const title = pick(nested, ["title", "name", "subject", "headline", "label", "path", "prompt", "description"]) ||
      pick(item, ["title", "name", "path"]) || "Untitled";
    const when = pick(nested, ["next_run_at_utc", "next_run_at", "published_at", "created_at", "updated_at", "date"]);
    const metaParts = [
      pick(nested, ["status", "state", "kind", "type", "source", "provider"]),
      pick(nested, ["cadence", "schedule", "cron"]),
      when ? when.slice(0, 16).replace("T", " ") : "",
      nested?.enabled === false ? "disabled" : nested?.enabled === true ? "enabled" : "",
      pick(nested, ["size_bytes", "size"]) ? `${pick(nested, ["size_bytes", "size"])} bytes` : "",
    ].filter(Boolean);
    const body = pick(nested, ["summary", "snippet", "description", "body", "text", "preview", "detail", "prompt", "reason", "action"]);
    return {
      id: pick(nested, ["id", "unit_id", "goal_id", "card_id", "ideaCardId", "job_id", "task_id", "schedule_id", "thread_id", "message_id", "approval_id", "space_id", "connector_id", "path"]) ||
        pick(item, ["id", "job_id", "ideaCardId", "path"]) || undefined,
      title: title.slice(0, 140),
      meta: metaParts.join(" · "),
      body: (body || detailBody(nested)).slice(0, 900),
    };
  });
}

export function countItems(value: any): number {
  const list = findList(value);
  return list ? flattenItems(list).length : 0;
}
