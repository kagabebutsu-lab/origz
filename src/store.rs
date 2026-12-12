use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Config {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
    #[serde(default)]
    pub accounts: BTreeMap<String, Account>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Account {
    pub provider: String,
    #[serde(default = "default_runtime")]
    pub runtime: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
}
fn default_runtime() -> String {
    "wrap".into()
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}
pub fn origz_home() -> PathBuf {
    std::env::var_os("ORIGZ_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".origz"))
}
pub fn expand_tilde(s: &str) -> PathBuf {
    if s == "~" {
        home_dir()
    } else if let Some(rest) = s.strip_prefix("~/") {
        home_dir().join(rest)
    } else {
        PathBuf::from(s)
    }
}
pub fn config_path() -> PathBuf {
    origz_home().join("config.json")
}

pub fn ensure_layout() -> io::Result<()> {
    for d in [
        origz_home(),
        origz_home().join("accounts"),
        origz_home().join("sessions"),
        origz_home().join("prompts"),
        origz_home().join("trash"),
    ] {
        fs::create_dir_all(&d)?;
        set_perm(&d, 0o700);
    }
    let review = origz_home().join("prompts/review.md");
    if !review.exists() {
        fs::write(
            &review,
            "Review the current diff. Report bugs, security issues, \
            and missing tests first, with file and line references. Do not edit files.\n",
        )?;
    }
    let mcp = origz_home().join("mcp.json");
    if !mcp.exists() {
        fs::write(&mcp, "{\n  \"mcpServers\": {}\n}\n")?;
    }
    Ok(())
}

#[cfg(unix)]
pub fn set_perm(p: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(p, fs::Permissions::from_mode(mode));
}
#[cfg(not(unix))]
pub fn set_perm(_p: &Path, _mode: u32) {}

pub fn load() -> io::Result<Config> {
    ensure_layout()?;
    let p = config_path();
    if !p.exists() {
        return Ok(Config::default());
    }
    let text = fs::read_to_string(&p)?;
    serde_json::from_str(&text).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

pub fn save(cfg: &Config) -> io::Result<()> {
    ensure_layout()?;
    let p = config_path();
    let tmp = origz_home().join(format!(".config.json.tmp-{}", std::process::id()));
    {
        let mut f = fs::File::create(&tmp)?;
        set_perm(&tmp, 0o600);
        f.write_all(serde_json::to_string_pretty(cfg).unwrap().as_bytes())?;
        f.write_all(b"\n")?;
        f.sync_all()?;
    }
    fs::rename(&tmp, &p)?;
    set_perm(&p, 0o600);
    Ok(())
}

pub fn account_dir(name: &str, account: &Account) -> PathBuf {
    match &account.dir {
        Some(d) => expand_tilde(d),
        None => origz_home().join("accounts").join(name),
    }
}
pub fn ensure_account_dir(name: &str, account: &Account) -> io::Result<PathBuf> {
    let d = account_dir(name, account);
    fs::create_dir_all(&d)?;
    set_perm(&d, 0o700);
    Ok(d)
}
pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_".contains(c))
}
pub fn trash_path(label: &str) -> PathBuf {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    origz_home().join("trash").join(format!("{label}-{ts}"))
}
pub fn move_to_trash(src: &Path, label: &str) -> io::Result<PathBuf> {
    ensure_layout()?;
    let dst = trash_path(label);
    match fs::rename(src, &dst) {
        Ok(()) => Ok(dst),
        Err(_) => {
            copy_recursive(src, &dst)?;
            fs::remove_dir_all(src)?;
            Ok(dst)
        }
    }
}
pub fn copy_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    if src.is_dir() {
        fs::create_dir_all(dst)?;
        for e in fs::read_dir(src)? {
            let e = e?;
            copy_recursive(&e.path(), &dst.join(e.file_name()))?;
        }
        Ok(())
    } else {
        if let Some(p) = dst.parent() {
            fs::create_dir_all(p)?;
        }
        fs::copy(src, dst).map(|_| ())
    }
}
