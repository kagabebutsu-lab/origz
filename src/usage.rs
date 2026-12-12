use crate::history;
use crate::providers;
use crate::run;
use crate::store::Config;
use std::collections::BTreeMap;
use std::io;

#[derive(Default, serde::Serialize)]
pub struct Totals {
    pub account: String,
    pub provider: String,
    pub sessions: usize,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost: f64,
    pub quota: String,
}

/// Local usage (session files, offline) always; vendor quota best-effort.
pub fn report(cfg: &Config, only: Option<&str>) -> Vec<Totals> {
    let entries = history::collect(cfg);
    let mut map: BTreeMap<String, Totals> = BTreeMap::new();
    for (name, account) in &cfg.accounts {
        if only.is_some_and(|o| o != name) {
            continue;
        }
        map.insert(
            name.clone(),
            Totals {
                account: name.clone(),
                provider: account.provider.clone(),
                quota: "n/a".into(),
                ..Default::default()
            },
        );
    }
    for e in entries {
        if let Some(t) = map.get_mut(&e.account) {
            t.sessions += 1;
            t.input_tokens += e.input_tokens;
            t.output_tokens += e.output_tokens;
            t.cost += e.cost;
        }
    }
    // Official quota command where the plan defines one (muse usage --json).
    for t in map.values_mut() {
        let Some(account) = cfg.accounts.get(&t.account) else {
            continue;
        };
        let Some(p) = providers::effective_provider(account) else {
            continue;
        };
        if let Some(args) = p.usage
            && let Ok(cmd) = run::build_command(
                &t.account,
                account,
                &args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            )
        {
            let mut cmd = cmd;
            if let Ok(out) = cmd.output()
                && out.status.success()
            {
                t.quota = String::from_utf8_lossy(&out.stdout).trim().to_string();
            }
        }
    }
    map.into_values().collect()
}

pub fn print(cfg: &Config, only: Option<&str>, json: bool) -> io::Result<()> {
    let rows = report(cfg, only);
    if json {
        println!("{}", serde_json::to_string_pretty(&rows).unwrap());
        return Ok(());
    }
    if rows.is_empty() {
        println!("No accounts. Add one with: origz add <provider>");
        return Ok(());
    }
    println!(
        "{:<24} {:<10} {:>8} {:>14} {:>14} {:>10}  quota",
        "account", "provider", "sessions", "input", "output", "cost $"
    );
    for t in rows {
        let quota: String = t.quota.chars().take(60).collect();
        println!(
            "{:<24} {:<10} {:>8} {:>14} {:>14} {:>10.4}  {}",
            t.account, t.provider, t.sessions, t.input_tokens, t.output_tokens, t.cost, quota
        );
    }
    Ok(())
}
