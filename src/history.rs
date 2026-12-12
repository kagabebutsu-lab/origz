use crate::providers;
use crate::store::{self, Config};
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Default)]
pub struct Entry {
    pub id: String,
    pub account: String,
    pub provider: String,
    pub runtime: String,
    pub cwd: String,
    pub first_prompt: String,
    pub path: String,
    pub modified: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost: f64,
}

pub fn jsonl_files(root: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for e in entries.flatten() {
        let p = e.path();
        if p.is_dir() {
            jsonl_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "jsonl") {
            out.push(p);
        }
    }
}

fn first_string(v: &Value, keys: &[&str]) -> Option<String> {
    match v {
        Value::Object(map) => {
            for k in keys {
                if let Some(s) = map.get(*k).and_then(|x| x.as_str())
                    && !s.is_empty()
                {
                    return Some(s.to_string());
                }
            }
            map.values().find_map(|x| first_string(x, keys))
        }
        Value::Array(a) => a.iter().find_map(|x| first_string(x, keys)),
        _ => None,
    }
}

fn sum_usage(v: &Value, e: &mut Entry) {
    match v {
        Value::Object(map) => {
            for (k, val) in map {
                let n = val.as_u64().unwrap_or(0);
                match k.as_str() {
                    "input_tokens" | "inputTokens" | "prompt_tokens" => e.input_tokens += n,
                    "output_tokens" | "outputTokens" | "completion_tokens" => e.output_tokens += n,
                    "cost" | "total_cost" | "cost_usd" => {
                        if let Some(c) = val.as_f64() {
                            e.cost += c;
                        } else {
                            sum_usage(val, e);
                        }
                    }
                    _ => sum_usage(val, e),
                }
            }
        }
        Value::Array(a) => a.iter().for_each(|x| sum_usage(x, e)),
        _ => {}
    }
}

fn parse_file(path: &Path, account: &str, provider: &str, runtime: &str) -> Entry {
    let mut e = Entry {
        account: account.into(),
        provider: provider.into(),
        runtime: runtime.into(),
        path: path.display().to_string(),
        id: path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default(),
        modified: fs::metadata(path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0),
        ..Default::default()
    };
    if let Ok(text) = fs::read_to_string(path) {
        for line in text.lines().take(2000) {
            let Ok(val) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if e.cwd.is_empty()
                && let Some(c) = first_string(&val, &["cwd", "workingDirectory", "projectPath"])
            {
                e.cwd = c;
            }
            if e.first_prompt.is_empty()
                && let Some(p) = first_string(&val, &["prompt", "firstPrompt", "title"])
            {
                e.first_prompt = p.chars().take(120).collect();
            }
            // A real session id in the payload beats the filename.
            if let Some(id) = first_string(&val, &["sessionId", "session_id"]) {
                e.id = id;
            }
            sum_usage(&val, &mut e);
        }
    }
    e
}

pub fn collect(cfg: &Config) -> Vec<Entry> {
    let mut out = Vec::new();
    for (name, account) in &cfg.accounts {
        let mut files = Vec::new();
        if account.runtime == "native" {
            jsonl_files(&store::origz_home().join("sessions"), &mut files);
        } else if let Some(p) = providers::effective_provider(account)
            && let Some(hist) = p.history
        {
            jsonl_files(&store::account_dir(name, account).join(hist), &mut files);
        }
        for f in files {
            out.push(parse_file(&f, name, &account.provider, &account.runtime));
        }
    }
    out.sort_by_key(|e| std::cmp::Reverse(e.modified));
    out.dedup_by(|a, b| a.path == b.path && a.account == b.account);
    out
}
