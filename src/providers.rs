use crate::store::{self, Account};
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub struct Provider {
    pub id: &'static str,
    pub bin: &'static str,
    pub env: fn(&Path) -> Vec<(&'static str, OsString)>,
    pub unset: &'static [&'static str],
    pub login: Option<&'static [&'static str]>,
    pub exec: Option<fn(&str, bool) -> Vec<String>>,
    pub resume: Option<fn(&str) -> Vec<String>>,
    pub history: Option<&'static str>,
    pub skills_dir: Option<&'static str>,
    pub usage: Option<&'static [&'static str]>,
    pub install: &'static str,
    pub note: Option<&'static str>,
}

fn v(pairs: Vec<(&'static str, PathBuf)>) -> Vec<(&'static str, OsString)> {
    pairs
        .into_iter()
        .map(|(k, p)| (k, p.into_os_string()))
        .collect()
}

pub static PROVIDERS: &[Provider] = &[
    Provider {
        id: "claude",
        bin: "claude",
        env: |dir| v(vec![("CLAUDE_CONFIG_DIR", dir.to_path_buf())]),
        unset: &["ANTHROPIC_API_KEY"],
        login: None,
        exec: Some(|p, json| {
            let mut a = vec!["-p".into()];
            if json {
                a.push("--output-format".into());
                a.push("json".into());
            }
            a.push(p.into());
            a
        }),
        resume: Some(|id| vec!["--resume".into(), id.into()]),
        history: Some("projects"),
        skills_dir: Some("skills"),
        usage: None,
        install: "https://claude.ai/download",
        note: None,
    },
    Provider {
        id: "codex",
        bin: "codex",
        env: |dir| v(vec![("CODEX_HOME", dir.to_path_buf())]),
        unset: &["OPENAI_API_KEY"],
        login: Some(&["login"]),
        exec: Some(|p, json| {
            let mut a = vec!["exec".into()];
            if json {
                a.push("--json".into());
            }
            a.push(p.into());
            a
        }),
        resume: Some(|id| vec!["resume".into(), id.into()]),
        history: Some("sessions"),
        skills_dir: None,
        usage: None,
        install: "npm install -g @openai/codex",
        note: None,
    },
    Provider {
        id: "copilot",
        bin: "copilot",
        env: |dir| v(vec![("COPILOT_HOME", dir.to_path_buf())]),
        unset: &["GH_TOKEN", "GITHUB_TOKEN"],
        login: None,
        exec: Some(|p, _json| vec!["-p".into(), p.into()]),
        resume: Some(|id| vec![format!("--resume={id}")]),
        history: Some("session-state"),
        skills_dir: None,
        usage: None,
        install: "https://github.com/github/copilot-cli",
        note: Some(
            "Copilot may sync sessions to the GitHub account; origz never changes that silently.",
        ),
    },
    Provider {
        id: "muse",
        bin: "muse",
        env: |dir| {
            vec![
                ("XDG_CONFIG_HOME", dir.join("config").into_os_string()),
                ("XDG_DATA_HOME", dir.join("data").into_os_string()),
                // Undocumented; without it all accounts share one Keychain item.
                ("TBH_CREDENTIAL_BACKEND", OsString::from("file")),
            ]
        },
        unset: &["META_API_KEY", "MODEL_API_KEY"],
        login: Some(&["login"]),
        exec: Some(|p, json| {
            let mut a = vec!["exec".into()];
            if json {
                a.push("--json".into());
            }
            a.push(p.into());
            a
        }),
        resume: Some(|id| vec!["resume".into(), id.into()]),
        history: Some("data/muse/sessions"),
        skills_dir: None,
        usage: Some(&["usage", "--json"]),
        install: "https://muse.ai",
        note: Some("Multi-account Muse depends on undocumented TBH_CREDENTIAL_BACKEND=file [?]."),
    },
    Provider {
        id: "pi",
        bin: "pi",
        env: |dir| {
            vec![
                ("PI_CODING_AGENT_DIR", dir.to_path_buf().into_os_string()),
                (
                    "PI_CODING_AGENT_SESSION_DIR",
                    store::origz_home().join("sessions").into_os_string(),
                ),
            ]
        },
        unset: &[],
        login: None,
        exec: Some(|p, json| {
            let mut a = Vec::new();
            if json {
                a.push("--mode".into());
                a.push("json".into());
            } else {
                a.push("-p".into());
            }
            a.push(p.into());
            a
        }),
        resume: Some(|id| vec!["--session".into(), id.into()]),
        history: None,
        skills_dir: Some("skills"),
        usage: None,
        install: "npm install -g @earendil-works/pi-coding-agent",
        note: Some("Native runtime; requires Node >= 22.19."),
    },
];

pub fn provider(id: &str) -> Option<&'static Provider> {
    PROVIDERS.iter().find(|p| p.id == id)
}
/// Native accounts may name any pi provider (anthropic, openai, copilot, ...);
/// the binary is always pi. Wrap accounts must name a known vendor CLI.
pub fn effective_provider(account: &Account) -> Option<&'static Provider> {
    if account.runtime == "native" {
        provider("pi")
    } else {
        provider(&account.provider)
    }
}
pub fn bin_for(account: &Account) -> &'static str {
    effective_provider(account).map(|p| p.bin).unwrap_or("pi")
}

pub fn setup_account(name: &str, account: &Account) -> io::Result<PathBuf> {
    let dir = store::ensure_account_dir(name, account)?;
    if account.runtime == "native" {
        setup_native(&dir)?;
    } else if account.provider == "muse" {
        setup_muse(&dir)?;
    }
    Ok(dir)
}

fn symlink(src: &Path, dst: &Path) -> io::Result<()> {
    if dst.exists() || dst.symlink_metadata().is_ok() {
        return Ok(());
    }
    if let Some(p) = dst.parent() {
        fs::create_dir_all(p)?;
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(src, dst)
    }
    #[cfg(not(unix))]
    {
        if src.is_dir() {
            store::copy_recursive(src, dst)
        } else {
            fs::copy(src, dst).map(|_| ())
        }
    }
}

/// Muse gets XDG_* pointing into the account; mirror the user's real
/// config/data entries (except muse/) so git/gh/etc. keep working.
fn setup_muse(dir: &Path) -> io::Result<()> {
    let home = store::home_dir();
    for (real, mine) in [
        (home.join(".config"), dir.join("config")),
        (home.join(".local/share"), dir.join("data")),
    ] {
        fs::create_dir_all(&mine)?;
        if let Ok(entries) = fs::read_dir(&real) {
            for e in entries.flatten() {
                if e.file_name() == "muse" {
                    continue;
                }
                let _ = symlink(&e.path(), &mine.join(e.file_name()));
            }
        }
    }
    Ok(())
}

const PI_EXTS: &[(&str, &str)] = &[
    ("origz-account.ts", include_str!("../pi-ext/account.ts")),
    ("origz-guard.ts", include_str!("../pi-ext/guard.ts")),
    ("origz-notify.ts", include_str!("../pi-ext/notify.ts")),
    ("origz-usage.ts", include_str!("../pi-ext/usage.ts")),
];

fn setup_native(dir: &Path) -> io::Result<()> {
    store::ensure_layout()?;
    let ext = dir.join("extensions");
    fs::create_dir_all(&ext)?;
    for (name, body) in PI_EXTS {
        let p = ext.join(name);
        if !p.exists() {
            fs::write(&p, body)?;
        }
    }
    let _ = symlink(&store::origz_home().join("prompts"), &dir.join("prompts"));
    let _ = symlink(&store::origz_home().join("mcp.json"), &dir.join("mcp.json"));
    Ok(())
}

pub fn check_account(name: &str, account: &Account) -> Vec<String> {
    let mut warnings = Vec::new();
    let dir = store::account_dir(name, account);
    if account.provider == "muse" && account.runtime != "native" {
        // auth.json with no provider means the file-backend login did not finish.
        let mut found = false;
        for cand in [
            dir.join("config/muse/auth.json"),
            dir.join("data/muse/auth.json"),
            dir.join("auth.json"),
        ] {
            if let Ok(text) = fs::read_to_string(&cand)
                && text.trim().len() > 2
                && text.contains(':')
            {
                found = true;
            }
        }
        if !found {
            warnings.push(format!(
                "{name}: no Muse provider in auth.json yet (login unfinished, or \
                 TBH_CREDENTIAL_BACKEND=file no longer works [?])"
            ));
        }
    }
    if let Some(p) = effective_provider(account)
        && let Some(note) = p.note
    {
        warnings.push(format!("{name}: {note}"));
    }
    warnings
}

pub fn which(bin: &str) -> Option<PathBuf> {
    if bin.contains('/') {
        let p = PathBuf::from(bin);
        return p.exists().then_some(p);
    }
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|d| d.join(bin))
        .find(|p| p.exists())
}
