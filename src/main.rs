mod guard;
mod history;
mod muse;
mod providers;
mod run;
mod skills;
mod store;
mod team;
mod tui;
mod usage;

use clap::{Parser, Subcommand};
use std::io::{self, Read, Write};
use std::process::ExitCode;
use store::{Account, Config};

/// One CLI for all AI agent accounts (Claude, Copilot, Muse, Codex, pi).
/// Run `origz <account>` to launch an account directly.
#[derive(Parser)]
#[command(name = "origz", version, about)]
struct Cli {
    #[command(subcommand)]
    command: Option<Cmd>,
}

#[derive(Subcommand)]
enum Cmd {
    /// Add an account (one isolated directory per account)
    Add {
        provider: String,
        #[arg(long)]
        name: Option<String>,
        #[arg(long, default_value = "wrap")]
        runtime: String,
        #[arg(long)]
        dir: Option<String>,
    },
    /// Full-screen TUI (default when run in a terminal)
    Tui,
    /// Muse module: your personal muse.ai agent (chat, feed, goals, ...)
    Muse {
        #[command(subcommand)]
        cmd: MuseSub,
        /// origz account slot holding the muse.ai login
        #[arg(long, default_value = "muse-office")]
        account: String,
    },
    /// List accounts with usage summary
    Ls,
    /// Set the default account
    Use { account: String },
    /// Remove an account (directory moves to trash)
    Rm {
        account: String,
        #[arg(long)]
        yes: bool,
    },
    /// Log in to an account with its isolated config directory
    Login { account: String },
    /// Non-interactive run: origz exec <account> "prompt" [--json]
    Exec {
        account: String,
        prompt: String,
        #[arg(long)]
        json: bool,
    },
    /// Credit / quota / tokens & cost
    Usage {
        account: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Cross-account session history
    History {
        #[arg(long)]
        account: Option<String>,
        #[arg(long)]
        search: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Resume a session with its source account and CLI
    Resume { id: String },
    /// Shared skills in ~/.agents/skills
    Skill {
        #[command(subcommand)]
        cmd: SkillCmd,
    },
    /// Check vendor binaries, Node, permissions, symlinks, account health
    Doctor,
    /// Update origz (and vendor CLIs with --tools)
    Update {
        #[arg(long)]
        tools: bool,
    },
    /// Deterministic guard scan for prompt-injection patterns
    Guard {
        #[command(subcommand)]
        cmd: GuardCmd,
    },
    /// Multi-agent team runs: lanes, checkpoint artifacts, fresh verifier
    Team {
        #[command(subcommand)]
        cmd: TeamCmd,
    },
}

#[derive(Subcommand)]
enum MuseSub {
    /// Import the muse.ai login from your browser (Firefox, or Chromium on macOS)
    Auth {
        #[command(subcommand)]
        cmd: MuseAuthSub,
    },
    /// Connection status: VM id and sessions
    Status,
    /// Main chat + side chats
    Threads,
    /// Recent messages
    History {
        #[arg(long)]
        thread: Option<String>,
        #[arg(long, default_value_t = 20)]
        limit: u64,
    },
    /// Send a message to your Muse and wait for the reply
    Send {
        text: String,
        #[arg(long)]
        thread: Option<String>,
        #[arg(long, default_value_t = 120)]
        wait: u64,
    },
    /// Feed units
    Feed {
        #[arg(long, default_value_t = 5)]
        limit: u64,
    },
    /// Goals
    Goals,
    /// Ideas
    Ideas,
    /// Scheduled tasks
    Tasks,
    /// Spaces
    Spaces,
    /// Wake the personal VM
    Wake,
    /// Escape hatch: any of the 457 gateway methods
    Raw {
        method: String,
        #[arg(long, default_value = "{}")]
        body: String,
    },
}

#[derive(Subcommand)]
enum MuseAuthSub {
    /// Read muse.ai cookies from a logged-in browser
    Export {
        #[arg(long, default_value = "auto")]
        browser: String,
        /// Browser profile name substring (see `auth list`)
        #[arg(long)]
        profile: Option<String>,
    },
    /// List every browser profile with a live muse.ai login
    List,
}

#[derive(Subcommand)]
enum SkillCmd {
    Add { source: String },
    Ls,
    Rm { name: String },
    Sync,
}
#[derive(Subcommand)]
enum GuardCmd {
    /// Scan a file (or stdin with -) for injection patterns
    Scan {
        path: String,
        #[arg(long)]
        json: bool,
    },
}
#[derive(Subcommand)]
enum TeamCmd {
    /// Create a run plan: verbatim spec, lane dirs, checkpoint
    Plan {
        task: String,
        #[arg(long, value_delimiter = ',')]
        lanes: Vec<String>,
    },
    /// Run lanes in parallel on one account, verify with a fresh account
    Run {
        #[arg(long)]
        account: String,
        #[arg(long)]
        verifier: Option<String>,
        #[arg(long, value_delimiter = ',')]
        lanes: Vec<String>,
        task: String,
    },
    /// Show checkpoint status for a run directory
    Status { run_dir: String },
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    // `origz <account> [-- args...]` direct launch, before clap sees it.
    let known = [
        "add",
        "tui",
        "muse",
        "ls",
        "use",
        "rm",
        "login",
        "exec",
        "usage",
        "history",
        "resume",
        "skill",
        "doctor",
        "update",
        "guard",
        "team",
        "help",
        "--help",
        "-h",
        "--version",
        "-V",
    ];
    if args.len() > 1 && !known.contains(&args[1].as_str()) {
        match store::load() {
            Ok(cfg) if cfg.accounts.contains_key(&args[1]) => {
                let mut rest: Vec<String> = args[2..].to_vec();
                if rest.first().map(|s| s.as_str()) == Some("--") {
                    rest.remove(0);
                }
                return finish(run::run_account(&cfg, &args[1], &rest, true));
            }
            Ok(_) => {
                eprintln!(
                    "origz: no account or command '{}' (try: origz ls, origz --help)",
                    args[1]
                );
                return ExitCode::from(2);
            }
            Err(e) => return finish(Err(e)),
        }
    }
    let cli = Cli::parse();
    match dispatch(cli) {
        Ok(code) => ExitCode::from(code.clamp(0, 255) as u8),
        Err(e) => {
            eprintln!("origz: {e}");
            ExitCode::from(1)
        }
    }
}
fn finish(r: io::Result<i32>) -> ExitCode {
    match r {
        Ok(code) => ExitCode::from(code.clamp(0, 255) as u8),
        Err(e) => {
            eprintln!("origz: {e}");
            ExitCode::from(1)
        }
    }
}

pub fn login_account(cfg: &Config, account: &str) -> io::Result<i32> {
    if cfg
        .accounts
        .get(account)
        .map(|a| a.provider == "muse")
        .unwrap_or(account.contains("muse"))
    {
        // The muse module talks to the personal muse.ai agent: login is
        // importing the browser session, like nikships/muse-cli.
        return muse::auth_export(account, "auto");
    }
    let acct = cfg.accounts.get(account).cloned().ok_or_else(|| {
        io::Error::new(io::ErrorKind::NotFound, format!("no account '{account}'"))
    })?;
    let p = providers::effective_provider(&acct)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "unknown provider"))?;
    if providers::which(p.bin).is_none() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("'{}' is not installed; install: {}", p.bin, p.install),
        ));
    }
    let args: Vec<String> = match p.login {
        Some(login) => login.iter().map(|s| s.to_string()).collect(),
        None => Vec::new(),
    };
    println!(
        "logging in {account} ({}, {}) with isolated dir {}",
        acct.provider,
        acct.runtime,
        store::account_dir(account, &acct).display()
    );
    run::run_account(cfg, account, &args, false)
}

pub fn resume_entry(cfg: &Config, e: &history::Entry) -> io::Result<i32> {
    let account = cfg
        .accounts
        .get(&e.account)
        .cloned()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "source account gone"))?;
    let p = providers::effective_provider(&account)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "unknown provider"))?;
    let make = p
        .resume
        .ok_or_else(|| io::Error::new(io::ErrorKind::Unsupported, "provider has no resume"))?;
    run::run_account(cfg, &e.account, &make(&e.id), false)
}

fn dispatch(cli: Cli) -> io::Result<i32> {
    let mut cfg: Config = store::load()?;
    match cli.command {
        None => tui::run(&cfg),
        Some(Cmd::Tui) => tui::run(&cfg),
        Some(Cmd::Muse { cmd, account }) => {
            let cmd = match cmd {
                MuseSub::Auth { cmd } => match cmd {
                    MuseAuthSub::Export { browser, profile } => {
                        muse::MuseCmd::AuthExport { browser, profile }
                    }
                    MuseAuthSub::List => muse::MuseCmd::AuthList,
                },
                MuseSub::Status => muse::MuseCmd::Status,
                MuseSub::Threads => muse::MuseCmd::Threads,
                MuseSub::History { thread, limit } => muse::MuseCmd::History { thread, limit },
                MuseSub::Send { text, thread, wait } => muse::MuseCmd::Send { text, thread, wait },
                MuseSub::Feed { limit } => muse::MuseCmd::Feed { limit },
                MuseSub::Goals => muse::MuseCmd::Goals,
                MuseSub::Ideas => muse::MuseCmd::Ideas,
                MuseSub::Tasks => muse::MuseCmd::Tasks,
                MuseSub::Spaces => muse::MuseCmd::Spaces,
                MuseSub::Wake => muse::MuseCmd::Wake,
                MuseSub::Raw { method, body } => muse::MuseCmd::Raw { method, body },
            };
            muse::run(&cfg, &account, cmd)
        }
        Some(Cmd::Add {
            provider,
            name,
            runtime,
            dir,
        }) => {
            if runtime != "wrap" && runtime != "native" {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "runtime must be wrap or native",
                ));
            }
            if runtime == "wrap" && providers::provider(&provider).is_none() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!(
                        "unknown wrap provider '{provider}' (claude|codex|copilot|muse|pi); \
                     use --runtime native for pi providers"
                    ),
                ));
            }
            let name = name.unwrap_or_else(|| {
                let mut n = provider.clone();
                let mut i = 2;
                while cfg.accounts.contains_key(&n) {
                    n = format!("{provider}-{i}");
                    i += 1;
                }
                n
            });
            if !store::valid_name(&name) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "account name: letters, digits, - and _ only",
                ));
            }
            if cfg.accounts.contains_key(&name) {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    format!("account '{name}' already exists"),
                ));
            }
            let account = Account {
                provider: provider.clone(),
                runtime: runtime.clone(),
                dir,
                env: Default::default(),
            };
            let path = providers::setup_account(&name, &account)?;
            if cfg.default.is_none() {
                cfg.default = Some(name.clone());
            }
            cfg.accounts.insert(name.clone(), account.clone());
            store::save(&cfg)?;
            println!("added {name} ({provider}, {runtime}) at {}", path.display());
            for w in providers::check_account(&name, &account) {
                println!("note: {w}");
            }
            if let Some(p) = providers::effective_provider(&account) {
                if providers::which(p.bin).is_none() {
                    println!("note: '{}' not on PATH; install: {}", p.bin, p.install);
                }
                if let Some(login) = p.login {
                    println!("login: origz {name} -- {}", login.join(" "));
                }
            }
            Ok(0)
        }
        Some(Cmd::Ls) => {
            if cfg.accounts.is_empty() {
                println!("No accounts yet. Add one: origz add claude --name main");
                return Ok(0);
            }
            let totals = usage::report(&cfg, None);
            for (name, a) in &cfg.accounts {
                let mark = if cfg.default.as_deref() == Some(name.as_str()) {
                    "*"
                } else {
                    " "
                };
                let t = totals.iter().find(|t| &t.account == name);
                let (sessions, cost) = t.map(|t| (t.sessions, t.cost)).unwrap_or((0, 0.0));
                println!(
                    "{mark} {:<24} {:<10} {:<7} sessions={} cost=${:.4} dir={}",
                    name,
                    a.provider,
                    a.runtime,
                    sessions,
                    cost,
                    store::account_dir(name, a).display()
                );
            }
            Ok(0)
        }
        Some(Cmd::Use { account }) => {
            if !cfg.accounts.contains_key(&account) {
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    format!("no account '{account}'"),
                ));
            }
            cfg.default = Some(account.clone());
            store::save(&cfg)?;
            println!("default account: {account}");
            Ok(0)
        }
        Some(Cmd::Rm { account, yes }) => {
            let Some(acct) = cfg.accounts.remove(&account) else {
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    format!("no account '{account}'"),
                ));
            };
            if !yes {
                print!("Move account '{account}' directory to trash? [y/N] ");
                io::stdout().flush()?;
                let mut line = String::new();
                io::stdin().read_line(&mut line)?;
                if line.trim().to_lowercase() != "y" {
                    println!("cancelled");
                    return Ok(0);
                }
            }
            let dir = store::account_dir(&account, &acct);
            if dir.exists() {
                let dst = store::move_to_trash(&dir, &format!("account-{account}"))?;
                println!("moved {} -> {}", dir.display(), dst.display());
            }
            if cfg.default.as_deref() == Some(account.as_str()) {
                cfg.default = cfg.accounts.keys().next().cloned();
            }
            store::save(&cfg)?;
            println!("removed {account}");
            Ok(0)
        }
        Some(Cmd::Login { account }) => login_account(&cfg, &account),
        Some(Cmd::Exec {
            account,
            prompt,
            json,
        }) => run::exec_account(&cfg, &account, &prompt, json),
        Some(Cmd::Usage { account, json }) => {
            usage::print(&cfg, account.as_deref(), json)?;
            Ok(0)
        }
        Some(Cmd::History {
            account,
            search,
            json,
        }) => {
            let mut entries = history::collect(&cfg);
            if let Some(a) = &account {
                entries.retain(|e| &e.account == a);
            }
            if let Some(s) = &search {
                let s = s.to_lowercase();
                entries.retain(|e| {
                    e.first_prompt.to_lowercase().contains(&s)
                        || e.id.to_lowercase().contains(&s)
                        || e.cwd.to_lowercase().contains(&s)
                });
            }
            if json {
                println!("{}", serde_json::to_string_pretty(&entries).unwrap());
            } else if entries.is_empty() {
                println!("No sessions found.");
            } else {
                for e in entries {
                    println!(
                        "{:<24} {:<10} {:<40} {} {}",
                        e.account, e.provider, e.id, e.cwd, e.first_prompt
                    );
                }
            }
            Ok(0)
        }
        Some(Cmd::Resume { id }) => {
            let entries = history::collect(&cfg);
            let Some(e) = entries.iter().find(|e| e.id == id || e.id.starts_with(&id)) else {
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    format!("no session '{id}' in history"),
                ));
            };
            let account =
                cfg.accounts.get(&e.account).cloned().ok_or_else(|| {
                    io::Error::new(io::ErrorKind::NotFound, "source account gone")
                })?;
            let p = providers::effective_provider(&account)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "unknown provider"))?;
            let make = p.resume.ok_or_else(|| {
                io::Error::new(io::ErrorKind::Unsupported, "provider has no resume")
            })?;
            run::run_account(&cfg, &e.account, &make(&e.id), false)
        }
        Some(Cmd::Skill { cmd }) => match cmd {
            SkillCmd::Add { source } => {
                let name = skills::add(&source)?;
                println!("added skill {name} to {}", skills::skills_home().display());
                for n in skills::sync(&cfg)? {
                    println!("{n}");
                }
                Ok(0)
            }
            SkillCmd::Ls => {
                let list = skills::list()?;
                if list.is_empty() {
                    println!("No skills in {}", skills::skills_home().display());
                }
                for (name, desc, _) in list {
                    println!("{:<28} {}", name, desc);
                }
                Ok(0)
            }
            SkillCmd::Rm { name } => {
                let dst = skills::remove(&name)?;
                println!("moved skill {name} -> {}", dst.display());
                Ok(0)
            }
            SkillCmd::Sync => {
                let notes = skills::sync(&cfg)?;
                if notes.is_empty() {
                    println!("nothing to sync");
                }
                for n in notes {
                    println!("{n}");
                }
                Ok(0)
            }
        },
        Some(Cmd::Doctor) => Ok(run::doctor(&cfg)),
        Some(Cmd::Update { tools }) => run::update(&cfg, tools),
        Some(Cmd::Guard { cmd }) => match cmd {
            GuardCmd::Scan { path, json } => {
                let text = if path == "-" {
                    let mut s = String::new();
                    io::stdin().read_to_string(&mut s)?;
                    s
                } else {
                    std::fs::read_to_string(&path)?
                };
                let findings = guard::scan(&text);
                let risk = guard::risk(&findings);
                let verdict = guard::verdict(risk);
                if json {
                    println!(
                        "{}",
                        serde_json::json!({
                        "risk": risk, "verdict": verdict, "findings": findings })
                    );
                } else {
                    println!("risk={risk} verdict={verdict}");
                    for f in &findings {
                        println!("  {:<24} +{:<3} {}", f.category, f.score, f.evidence);
                    }
                }
                Ok(if verdict == "block" { 2 } else { 0 })
            }
        },
        Some(Cmd::Team { cmd }) => match cmd {
            TeamCmd::Plan { task, lanes } => {
                let lanes = if lanes.is_empty() {
                    vec!["main".into()]
                } else {
                    lanes
                };
                let (root, cp) = team::create_plan(&task, &lanes)?;
                println!("run {} at {}", cp.run_id, root.display());
                println!("lanes: {}", lanes.join(", "));
                Ok(0)
            }
            TeamCmd::Run {
                account,
                verifier,
                lanes,
                task,
            } => {
                let lanes = if lanes.is_empty() {
                    vec!["main".into()]
                } else {
                    lanes
                };
                team::run_team(&cfg, &account, verifier.as_deref(), &task, &lanes)
            }
            TeamCmd::Status { run_dir } => {
                let cp = team::load_checkpoint(&std::path::PathBuf::from(&run_dir))?;
                println!("{}", serde_json::to_string_pretty(&cp).unwrap());
                Ok(0)
            }
        },
    }
}
