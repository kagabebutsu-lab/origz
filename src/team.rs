//! Helpful multi-agent patterns, as runtime mechanics rather than prompts:
//! lanes with exclusive ownership, builder/verifier separation, verbatim
//! task specs, checkpoint artifacts on disk, and status decided by exit
//! codes and artifact presence — never by an agent's claim of success.

use crate::run;
use crate::store::Config;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LaneState {
    pub lane: String,
    pub status: String, // pending | done | failed
    pub exit_code: Option<i32>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Checkpoint {
    pub run_id: String,
    pub task: String,
    pub lanes: Vec<LaneState>,
    pub verifier: String, // pending | pass | fail | skipped
}

pub fn runs_root() -> PathBuf {
    std::env::var_os("ORIGZ_RUNS_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(".origz/runs"))
}
fn run_id() -> String {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("run-{ts}-{}", std::process::id())
}

pub fn create_plan(task: &str, lanes: &[String]) -> io::Result<(PathBuf, Checkpoint)> {
    let id = run_id();
    let root = runs_root().join(&id);
    fs::create_dir_all(&root)?;
    // Verbatim spec: coordinators paraphrasing the request is a top
    // multi-agent failure mode, so the original words are the artifact.
    fs::write(
        root.join("spec.md"),
        format!("# Task (verbatim)\n\n{task}\n"),
    )?;
    let mut states = Vec::new();
    for lane in lanes {
        let dir = root.join("lanes").join(lane);
        fs::create_dir_all(&dir)?;
        fs::write(
            dir.join("TASK.md"),
            format!(
                "# Lane: {lane}\n\n## Original task (verbatim)\n\n{task}\n\n\
             ## Lane rules\n- Work only inside this lane's scope; do not edit other lanes' files.\n\
             - Write evidence/artifacts before any summary.\n\
             - Your result file is the deliverable; claims without artifacts do not count.\n"
            ),
        )?;
        states.push(LaneState {
            lane: lane.clone(),
            status: "pending".into(),
            exit_code: None,
        });
    }
    fs::create_dir_all(root.join("verifier"))?;
    let cp = Checkpoint {
        run_id: id,
        task: task.into(),
        lanes: states,
        verifier: "pending".into(),
    };
    save_checkpoint(&root, &cp)?;
    Ok((root, cp))
}

fn save_checkpoint(root: &Path, cp: &Checkpoint) -> io::Result<()> {
    fs::write(
        root.join("checkpoint.json"),
        serde_json::to_string_pretty(cp).unwrap() + "\n",
    )
}
pub fn load_checkpoint(root: &Path) -> io::Result<Checkpoint> {
    let text = fs::read_to_string(root.join("checkpoint.json"))?;
    serde_json::from_str(&text).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

pub fn run_team(
    cfg: &Config,
    account: &str,
    verifier: Option<&str>,
    task: &str,
    lanes: &[String],
) -> io::Result<i32> {
    let (root, mut cp) = create_plan(task, lanes)?;
    println!("run: {}", root.display());
    // Lanes run in parallel threads; each writes only its own artifact.
    let mut handles = Vec::new();
    for lane in lanes {
        let cfg = cfg.clone();
        let account = account.to_string();
        let root = root.clone();
        let lane = lane.clone();
        let task = task.to_string();
        handles.push(std::thread::spawn(move || {
            let prompt = format!(
                "Original task (verbatim):\n{task}\n\nYou own lane '{lane}' only. \
                 Do that part, then output the result artifact as your reply. \
                 Evidence first, summary last."
            );
            let out = run::exec_capture(&cfg, &account, &prompt, false);
            let dir = root.join("lanes").join(&lane);
            match out {
                Ok(o) => {
                    let _ = fs::write(dir.join("result.md"), &o.stdout);
                    let _ = fs::write(dir.join("stderr.log"), &o.stderr);
                    (lane, o.status.code().unwrap_or(1))
                }
                Err(e) => {
                    let _ = fs::write(dir.join("stderr.log"), e.to_string());
                    (lane, 1)
                }
            }
        }));
    }
    for h in handles {
        let (lane, code) = h.join().unwrap_or_else(|_| ("?".into(), 1));
        if let Some(s) = cp.lanes.iter_mut().find(|s| s.lane == lane) {
            // Status from exit code + artifact presence, not agent claims.
            let artifact = root.join("lanes").join(&lane).join("result.md");
            let has_artifact = fs::metadata(&artifact)
                .map(|m| m.len() > 0)
                .unwrap_or(false);
            s.exit_code = Some(code);
            s.status = if code == 0 && has_artifact {
                "done"
            } else {
                "failed"
            }
            .into();
        }
    }
    save_checkpoint(&root, &cp)?;

    // Builder/verifier separation: a fresh account reviews artifacts only.
    match verifier {
        Some(vname) => {
            let mut evidence = String::new();
            for lane in lanes {
                let p = root.join("lanes").join(lane).join("result.md");
                evidence.push_str(&format!(
                    "\n## Lane {lane}\n{}\n",
                    fs::read_to_string(&p).unwrap_or_else(|_| "(missing artifact)".into())
                ));
            }
            let prompt = format!(
                "You are a read-only verifier in a fresh context. Original task (verbatim):\n\
                 {task}\n\nLane artifacts:{evidence}\n\nReply with first line PASS or FAIL, \
                 then concrete defects with references. Do not trust lane claims; \
                 judge only the artifacts."
            );
            match run::exec_capture(cfg, vname, &prompt, false) {
                Ok(o) => {
                    let text = String::from_utf8_lossy(&o.stdout).to_string();
                    fs::write(root.join("verifier/report.md"), &text)?;
                    cp.verifier = if text.trim_start().to_uppercase().starts_with("PASS") {
                        "pass"
                    } else {
                        "fail"
                    }
                    .into();
                }
                Err(e) => {
                    fs::write(root.join("verifier/report.md"), e.to_string())?;
                    cp.verifier = "fail".into();
                }
            }
        }
        None => cp.verifier = "skipped".into(),
    }
    save_checkpoint(&root, &cp)?;
    let lanes_ok = cp.lanes.iter().all(|l| l.status == "done");
    println!(
        "lanes: {}  verifier: {}  checkpoint: {}",
        cp.lanes
            .iter()
            .map(|l| format!("{}={}", l.lane, l.status))
            .collect::<Vec<_>>()
            .join(", "),
        cp.verifier,
        root.join("checkpoint.json").display()
    );
    Ok(if lanes_ok && cp.verifier != "fail" {
        0
    } else {
        1
    })
}
