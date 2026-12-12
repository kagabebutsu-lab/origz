use crate::providers;
use crate::store::{self, Config};
use std::fs;
use std::io;
use std::path::PathBuf;
use std::process::Command;

pub fn skills_home() -> PathBuf {
    std::env::var_os("ORIGZ_SKILLS_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| store::home_dir().join(".agents/skills"))
}

fn frontmatter(skill_md: &std::path::Path) -> (String, String) {
    let text = fs::read_to_string(skill_md).unwrap_or_default();
    let mut name = String::new();
    let mut desc = String::new();
    for line in text.lines().take(30) {
        if let Some(v) = line.strip_prefix("name:") {
            name = v.trim().into();
        }
        if let Some(v) = line.strip_prefix("description:") {
            desc = v.trim().into();
        }
    }
    (name, desc)
}

pub fn list() -> io::Result<Vec<(String, String, PathBuf)>> {
    let home = skills_home();
    fs::create_dir_all(&home)?;
    let mut out = Vec::new();
    for e in fs::read_dir(&home)?.flatten() {
        let md = e.path().join("SKILL.md");
        if md.exists() {
            let (mut name, desc) = frontmatter(&md);
            if name.is_empty() {
                name = e.file_name().to_string_lossy().into_owned();
            }
            out.push((name, desc, e.path()));
        }
    }
    out.sort();
    Ok(out)
}

pub fn add(source: &str) -> io::Result<String> {
    let home = skills_home();
    fs::create_dir_all(&home)?;
    let is_git =
        source.ends_with(".git") || source.starts_with("https://") || source.starts_with("git@");
    let staging = store::origz_home()
        .join("trash")
        .join(format!("skill-staging-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staging);
    if is_git {
        let status = Command::new("git")
            .args(["clone", "--depth", "1", source])
            .arg(&staging)
            .status()?;
        if !status.success() {
            return Err(io::Error::other(format!("git clone failed for {source}")));
        }
    } else {
        store::copy_recursive(&store::expand_tilde(source), &staging)?;
    }
    // A repo may hold the skill at its root or in a subdirectory.
    let root = if staging.join("SKILL.md").exists() {
        staging.clone()
    } else {
        fs::read_dir(&staging)?
            .flatten()
            .map(|e| e.path())
            .find(|p| p.join("SKILL.md").exists())
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidData, "no SKILL.md found in source")
            })?
    };
    let (mut name, _) = frontmatter(&root.join("SKILL.md"));
    if name.is_empty() {
        name = root
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "skill".into());
    }
    if !store::valid_name(&name) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("bad skill name '{name}'"),
        ));
    }
    let dst = home.join(&name);
    if dst.exists() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!("skill '{name}' already exists; remove it first"),
        ));
    }
    store::copy_recursive(&root, &dst)?;
    let _ = fs::remove_dir_all(&staging);
    Ok(name)
}

pub fn remove(name: &str) -> io::Result<PathBuf> {
    let dst = skills_home().join(name);
    if !dst.exists() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("no skill '{name}'"),
        ));
    }
    store::move_to_trash(&dst, &format!("skill-{name}"))
}

/// Codex, Copilot CLI and Muse read ~/.agents/skills directly.
/// Only Claude and pi accounts need symlinks; existing dirs win.
pub fn sync(cfg: &Config) -> io::Result<Vec<String>> {
    let mut notes = Vec::new();
    for (name, account) in &cfg.accounts {
        let Some(p) = providers::effective_provider(account) else {
            continue;
        };
        let Some(rel) = p.skills_dir else { continue };
        let target_root = store::account_dir(name, account).join(rel);
        fs::create_dir_all(&target_root)?;
        for (skill, _, src) in list()? {
            let dst = target_root.join(&skill);
            if dst.exists() || dst.symlink_metadata().is_ok() {
                notes.push(format!("{name}: {skill} exists, kept account copy"));
                continue;
            }
            #[cfg(unix)]
            std::os::unix::fs::symlink(&src, &dst)?;
            #[cfg(not(unix))]
            store::copy_recursive(&src, &dst)?;
            notes.push(format!("{name}: linked {skill}"));
        }
    }
    Ok(notes)
}
