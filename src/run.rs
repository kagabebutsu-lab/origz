use crate::providers;
use crate::store::{self, Account, Config};
use std::io::{self, BufRead, Write};
use std::process::{Command, Output, Stdio};

pub fn build_command(name: &str, account: &Account, args: &[String]) -> io::Result<Command> {
    let dir = providers::setup_account(name, account)?;
    let p = providers::effective_provider(account).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("unknown provider '{}' for wrap runtime", account.provider),
        )
    })?;
    let mut cmd = Command::new(p.bin);
    cmd.args(args);
    for k in p.unset {
        cmd.env_remove(k);
    }
    for (k, val) in (p.env)(&dir) {
        cmd.env(k, val);
    }
    for (k, val) in &account.env {
        cmd.env(k, val);
    }
    cmd.env("ORIGZ_ACCOUNT", name);
    cmd.env("ORIGZ_HOME", store::origz_home());
    if account.runtime == "native" && !account.env.contains_key("ORIGZ_GUARD") {
        cmd.env("ORIGZ_GUARD", "workspace-write");
    }
    Ok(cmd)
}

/// Run an account. Direct launches exec() on Unix so TTY/signals/exit code
/// are the vendor CLI's own. Native launches loop to honour /account switch
/// requests written by pi-ext/account.ts, resuming the shared session.
pub fn run_account(cfg: &Config, name: &str, args: &[String], replace: bool) -> io::Result<i32> {
    let account = cfg
        .accounts
        .get(name)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("no account '{name}'")))?;
    if account.runtime == "native" {
        return run_native(cfg, name, args);
    }
    let mut cmd = build_command(name, account, args)?;
    #[cfg(unix)]
    if replace {
        use std::os::unix::process::CommandExt;
        return Err(cmd.exec());
    }
    let _ = replace;
    Ok(cmd.status()?.code().unwrap_or(1))
}

fn run_native(cfg: &Config, start: &str, args: &[String]) -> io::Result<i32> {
    let mut current = start.to_string();
    let mut extra: Vec<String> = args.to_vec();
    loop {
        let account = cfg.accounts.get(&current).ok_or_else(|| {
            io::Error::new(io::ErrorKind::NotFound, format!("no account '{current}'"))
        })?;
        if account.runtime != "native" {
            eprintln!("origz: /account target '{current}' is not a native account");
            return Ok(1);
        }
        let mut cmd = build_command(&current, account, &extra)?;
        let code = cmd.status()?.code().unwrap_or(1);
        let switch = store::origz_home().join("switch.json");
        let Ok(text) = std::fs::read_to_string(&switch) else {
            return Ok(code);
        };
        let _ = std::fs::remove_file(&switch);
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) else {
            return Ok(code);
        };
        let Some(next) = val.get("account").and_then(|a| a.as_str()) else {
            return Ok(code);
        };
        current = next.to_string();
        extra = Vec::new();
        if let Some(sf) = val.get("sessionFile").and_then(|s| s.as_str()) {
            extra.push("--session".into());
            extra.push(sf.into());
        }
    }
}

pub fn exec_capture(cfg: &Config, name: &str, prompt: &str, json: bool) -> io::Result<Output> {
    let account = cfg
        .accounts
        .get(name)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("no account '{name}'")))?;
    let p = providers::effective_provider(account)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "unknown provider"))?;
    let make = p.exec.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::Unsupported,
            format!("{} has no non-interactive exec", p.id),
        )
    })?;
    build_command(name, account, &make(prompt, json))?
        .stdin(Stdio::null())
        .output()
}

pub fn exec_account(cfg: &Config, name: &str, prompt: &str, json: bool) -> io::Result<i32> {
    let out = exec_capture(cfg, name, prompt, json)?;
    io::stdout().write_all(&out.stdout)?;
    io::stderr().write_all(&out.stderr)?;
    Ok(out.status.code().unwrap_or(1))
}

/// Account picker: type to filter, number or name to launch, q to quit.
/// After the session closes it returns to the picker.
pub fn picker(cfg: &Config) -> io::Result<i32> {
    if cfg.accounts.is_empty() {
        println!(
            "No accounts yet. Add one:\n  origz add claude --name main\n  \
                  origz add muse --name muse-office\n  origz add copilot --runtime native"
        );
        return Ok(0);
    }
    let stdin = io::stdin();
    loop {
        let names: Vec<&String> = cfg.accounts.keys().collect();
        for (i, n) in names.iter().enumerate() {
            let a = &cfg.accounts[*n];
            let mark = if cfg.default.as_deref() == Some(n.as_str()) {
                "*"
            } else {
                " "
            };
            println!(
                "{mark} {:>2}. {:<24} {} ({})",
                i + 1,
                n,
                a.provider,
                a.runtime
            );
        }
        print!("origz> account, number, filter text, or q: ");
        io::stdout().flush()?;
        let mut line = String::new();
        if stdin.lock().read_line(&mut line)? == 0 {
            return Ok(0);
        }
        let choice = line.trim();
        if choice.is_empty() {
            if let Some(d) = &cfg.default {
                run_account(cfg, d, &[], false)?;
            }
            continue;
        }
        if choice == "q" || choice == "quit" {
            return Ok(0);
        }
        if let Ok(n) = choice.parse::<usize>()
            && let Some(name) = names.get(n.wrapping_sub(1))
        {
            run_account(cfg, name, &[], false)?;
            continue;
        }
        if cfg.accounts.contains_key(choice) {
            run_account(cfg, choice, &[], false)?;
            continue;
        }
        let matches: Vec<&&String> = names
            .iter()
            .filter(|n| n.to_lowercase().contains(&choice.to_lowercase()))
            .collect();
        match matches.len() {
            1 => {
                run_account(cfg, matches[0], &[], false)?;
            }
            0 => println!("No account matches '{choice}'."),
            _ => println!(
                "Matches: {}",
                matches
                    .iter()
                    .map(|s| s.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        }
    }
}

pub fn doctor(cfg: &Config) -> i32 {
    let mut problems = 0;
    println!("origz home: {}", store::origz_home().display());
    for p in providers::PROVIDERS {
        match providers::which(p.bin) {
            Some(path) => println!("ok      {:<8} {}", p.bin, path.display()),
            None => println!("missing {:<8} install: {}", p.bin, p.install),
        }
    }
    match Command::new("node").arg("--version").output() {
        Ok(o) => println!(
            "ok      node     {}",
            String::from_utf8_lossy(&o.stdout).trim()
        ),
        Err(_) => println!("missing node     needed (>=22.19) only for native pi accounts"),
    }
    for (name, account) in &cfg.accounts {
        let dir = store::account_dir(name, account);
        if !dir.exists() {
            println!("warn    {name}: account dir missing: {}", dir.display());
            problems += 1;
        }
        for w in providers::check_account(name, account) {
            println!("warn    {w}");
        }
    }
    if problems == 0 {
        println!("doctor: no structural problems");
    }
    problems
}

pub fn update(cfg: &Config, tools: bool) -> io::Result<i32> {
    println!(
        "origz {} — checking latest release…",
        env!("CARGO_PKG_VERSION")
    );
    // Self-update: rerun the curl installer into this binary's directory.
    // Accounts in ~/.origz are untouched.
    #[cfg(windows)]
    let status = Command::new("powershell")
        .args([
            "-ExecutionPolicy",
            "ByPass",
            "-c",
            "irm https://raw.githubusercontent.com/kagabebutsu-lab/origz/main/install.ps1 | iex",
        ])
        .status();
    #[cfg(not(windows))]
    let status = {
        let install_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()));
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(
            "curl -fsSL https://raw.githubusercontent.com/kagabebutsu-lab/origz/main/install.sh | sh",
        );
        if let Some(dir) = install_dir {
            cmd.env("ORIGZ_INSTALL_DIR", dir);
        }
        cmd.status()
    };
    match status {
        Ok(s) if s.success() => println!("origz updated to the latest release"),
        Ok(s) => println!("self-update exited with {s}; rerun the curl installer manually"),
        Err(e) => println!("self-update failed: {e}; rerun the curl installer manually"),
    }
    if tools {
        let mut seen = Vec::new();
        for account in cfg.accounts.values() {
            let bin = providers::bin_for(account);
            if seen.contains(&bin) {
                continue;
            }
            seen.push(bin);
            if providers::which(bin).is_none() {
                println!("skip {bin}: not installed");
                continue;
            }
            println!("updating {bin}…");
            let _ = Command::new(bin).arg("update").status();
        }
    }
    Ok(0)
}
