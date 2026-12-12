//! Muse module: a client for the user's personal muse.ai agent.
//!
//! Modeled on nikships/muse-cli (MIT): borrow the browser login once
//! (`origz muse auth export`), then talk to the personal VM gateway
//! directly — HTTPS auth chain, then a Noise_XX_25519_AESGCM_SHA256
//! WebSocket carrying protobuf envelopes. Route table in
//! `muse_routes.json` (457 gateway methods) enables `origz muse raw`.

use crate::store::{self, Config};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
                  (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36";
const GATEWAY_HOST: &str = "hatch.metaaivm.com";
const ROUTES_JSON: &str = include_str!("muse_routes.json");

fn err(kind: io::ErrorKind, msg: impl Into<String>) -> io::Error {
    io::Error::new(kind, msg.into())
}

// ---------------------------------------------------------------- cookies

pub fn cookies_path(account: &str) -> PathBuf {
    store::origz_home()
        .join("accounts")
        .join(account)
        .join("muse-cookies.txt")
}

pub fn has_login(account: &str) -> bool {
    cookies_path(account).exists()
}

/// Accept an `a=b; c=d` line, a JSON object, or a Netscape cookie jar.
pub fn parse_cookies(text: &str) -> io::Result<String> {
    let raw = text.trim();
    if raw.starts_with('{')
        && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw)
    {
        let inner = match map.get("cookies") {
            Some(Value::Object(c)) => c.clone(),
            _ => map,
        };
        let parts: Vec<String> = inner
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|v| format!("{k}={v}")))
            .collect();
        if !parts.is_empty() {
            return Ok(parts.join("; "));
        }
    }
    let mut parts = Vec::new();
    let mut jar_rows = false;
    for line in text.lines() {
        let line = line.strip_prefix("#HttpOnly_").unwrap_or(line);
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() >= 7 {
            jar_rows = true;
            if cols[0].eq_ignore_ascii_case("muse.ai") || cols[0].eq_ignore_ascii_case(".muse.ai") {
                parts.push(format!("{}={}", cols[5], cols[6]));
            }
        }
    }
    if !parts.is_empty() {
        return Ok(parts.join("; "));
    }
    if !jar_rows && raw.contains("hatch_sess=") {
        for line in raw.lines() {
            let line = line.trim();
            if line.contains('=') && line.contains(';') {
                return Ok(line.to_string());
            }
        }
        return Ok(raw.split_whitespace().collect::<Vec<_>>().join(" "));
    }
    Err(err(
        io::ErrorKind::InvalidData,
        "could not parse cookies (need hatch_sess)",
    ))
}

fn load_cookies(account: &str) -> io::Result<String> {
    if let Ok(c) = std::env::var("ORIGZ_MUSE_COOKIES")
        && !c.trim().is_empty()
    {
        return parse_cookies(&c);
    }
    let path = cookies_path(account);
    let text = std::fs::read_to_string(&path).map_err(|_| {
        err(
            io::ErrorKind::NotFound,
            format!(
                "no muse.ai login for '{account}'; run: origz muse auth export --account {account}"
            ),
        )
    })?;
    parse_cookies(&text)
}

fn save_cookies(account: &str, cookies: &str, source: &str) -> io::Result<()> {
    if !cookies.contains("hatch_sess=") || cookies.contains("hatch_sess=;") {
        return Err(err(
            io::ErrorKind::InvalidData,
            "exported cookies have no hatch_sess; log in at muse.ai first",
        ));
    }
    let path = cookies_path(account);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&path, format!("{cookies}\n"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    }
    let count = cookies.matches('=').count();
    println!(
        "saved {count} muse.ai cookies for {account} to {} (from {source})",
        path.display()
    );
    Ok(())
}

// ------------------------------------------------------------- auth export

fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default()
}

fn copy_db(src: &Path) -> io::Result<PathBuf> {
    let dst = std::env::temp_dir().join(format!(
        "origz-cookies-{}-{}.sqlite",
        std::process::id(),
        src.file_name().unwrap_or_default().to_string_lossy()
    ));
    std::fs::copy(src, &dst)?;
    for suffix in ["-wal", "-shm", "-journal"] {
        let side = PathBuf::from(format!("{}{suffix}", src.display()));
        if side.exists() {
            let _ = std::fs::copy(&side, format!("{}{suffix}", dst.display()));
        }
    }
    Ok(dst)
}

fn firefox_roots() -> Vec<PathBuf> {
    let h = home();
    let mut roots = vec![
        h.join("Library/Application Support/Firefox/Profiles"),
        h.join(".mozilla/firefox"),
        h.join("snap/firefox/common/.mozilla/firefox"),
        h.join(".var/app/org.mozilla.firefox/.mozilla/firefox"),
    ];
    if let Ok(appdata) = std::env::var("APPDATA") {
        roots.push(PathBuf::from(appdata).join("Mozilla/Firefox/Profiles"));
    }
    roots
}

#[derive(Clone, Debug)]
pub struct LoginCandidate {
    pub browser: String,
    pub profile: String,
    pub cookies: String,
    pub expiry_ms: i64,
}

impl LoginCandidate {
    pub fn label(&self) -> String {
        let days = ((self.expiry_ms
            - SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0))
            / 86_400_000)
            .max(0);
        format!("{} · {} · expires in {days}d", self.browser, self.profile)
    }
}

/// Every browser profile with a live muse.ai login, newest first.
pub fn login_candidates() -> Vec<LoginCandidate> {
    let mut all = firefox_candidates();
    all.extend(chromium_candidates(None));
    // Dedupe identical sessions copied across profiles.
    let mut seen = std::collections::HashSet::new();
    all.retain(|c| {
        let hatch = c
            .cookies
            .split(';')
            .find(|p| p.trim().starts_with("hatch_sess="))
            .unwrap_or("")
            .trim()
            .to_string();
        seen.insert(hatch)
    });
    all.sort_by_key(|c| std::cmp::Reverse(c.expiry_ms));
    all
}

/// Firefox stores cookie values in plain text on every platform.
fn firefox_candidates() -> Vec<LoginCandidate> {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut out = Vec::new();
    for root in firefox_roots() {
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let db = entry.path().join("cookies.sqlite");
            if !db.exists() {
                continue;
            }
            let Ok(tmp) = copy_db(&db) else { continue };
            let found = (|| -> Option<(i64, String)> {
                let conn = rusqlite::Connection::open(&tmp).ok()?;
                let mut stmt = conn
                    .prepare(
                        "SELECT name, value, expiry FROM moz_cookies \
                         WHERE host IN ('muse.ai', '.muse.ai') AND originAttributes = ''",
                    )
                    .ok()?;
                let rows = stmt
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                        ))
                    })
                    .ok()?;
                let mut parts = Vec::new();
                let mut hatch_expiry = 0i64;
                for row in rows.flatten() {
                    let (name, value, expiry) = row;
                    // expiry is ms in current Firefox, seconds in older ones.
                    let expiry_ms = if expiry > 10_000_000_000 {
                        expiry
                    } else {
                        expiry * 1000
                    };
                    if expiry_ms > 0 && expiry_ms < now_ms {
                        continue;
                    }
                    if name == "hatch_sess" && !value.is_empty() {
                        hatch_expiry = expiry_ms;
                    }
                    if !value.is_empty() {
                        parts.push(format!("{name}={value}"));
                    }
                }
                if hatch_expiry > 0 && !parts.is_empty() {
                    Some((hatch_expiry, parts.join("; ")))
                } else {
                    None
                }
            })();
            let _ = std::fs::remove_file(&tmp);
            if let Some((expiry, cookies)) = found {
                out.push(LoginCandidate {
                    browser: "firefox".into(),
                    profile: entry.file_name().to_string_lossy().to_string(),
                    cookies,
                    expiry_ms: expiry,
                });
            }
        }
    }
    out
}

fn export_firefox() -> Option<(String, String)> {
    firefox_candidates()
        .into_iter()
        .max_by_key(|c| c.expiry_ms)
        .map(|c| (c.cookies, format!("firefox ({})", c.profile)))
}

#[cfg(target_os = "macos")]
fn chromium_browsers() -> Vec<(&'static str, &'static str, &'static str)> {
    // (flag name, Application Support dir, keychain item)
    vec![
        ("chrome", "Google/Chrome", "Chrome Safe Storage"),
        ("brave", "BraveSoftware/Brave-Browser", "Brave Safe Storage"),
        ("arc", "Arc/User Data", "Arc Safe Storage"),
        ("edge", "Microsoft Edge", "Microsoft Edge Safe Storage"),
        ("chromium", "Chromium", "Chromium Safe Storage"),
    ]
}

#[cfg(target_os = "macos")]
fn keychain_password(item: &str) -> Option<String> {
    let out = std::process::Command::new("security")
        .args(["find-generic-password", "-s", item, "-w"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let pw = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if pw.is_empty() { None } else { Some(pw) }
}

#[cfg(target_os = "macos")]
fn decrypt_chromium_value(encrypted: &[u8], key: &[u8], host: &str) -> Option<String> {
    use aes::cipher::{BlockDecryptMut, KeyIvInit};
    let data = encrypted.strip_prefix(b"v10")?;
    let iv = [b' '; 16];
    let mut buf = data.to_vec();
    let plain = cbc::Decryptor::<aes::Aes128>::new(key.into(), (&iv).into())
        .decrypt_padded_mut::<aes::cipher::block_padding::Pkcs7>(&mut buf)
        .ok()?;
    // Chromium 130+ prefixes SHA-256(host_key); strip when it matches.
    use sha2::Digest;
    let digest = sha2::Sha256::digest(host.as_bytes());
    let plain = if plain.len() > 32 && plain[..32] == digest[..] {
        &plain[32..]
    } else {
        plain
    };
    String::from_utf8(plain.to_vec()).ok()
}

/// macOS Chromium browsers: decrypt muse.ai rows with the Safe Storage key.
#[cfg(target_os = "macos")]
fn chromium_candidates(only: Option<&str>) -> Vec<LoginCandidate> {
    let mut out = Vec::new();
    let base = home().join("Library/Application Support");
    let now_us = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| (d.as_secs() as i64 + 11_644_473_600) * 1_000_000)
        .unwrap_or(0);
    for (name, dir, item) in chromium_browsers() {
        if only.map(|o| o != name).unwrap_or(false) {
            continue;
        }
        let root = base.join(dir);
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        let mut profiles: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        profiles.sort();
        for profile in profiles {
            for rel in ["Network/Cookies", "Cookies"] {
                let db = profile.join(rel);
                if !db.exists() {
                    continue;
                }
                let Ok(tmp) = copy_db(&db) else { continue };
                let rows = (|| -> Vec<(String, String, Vec<u8>)> {
                    let Ok(conn) = rusqlite::Connection::open(&tmp) else {
                        return Vec::new();
                    };
                    let Ok(mut stmt) = conn.prepare(
                        "SELECT host_key, name, encrypted_value, expires_utc FROM cookies \
                         WHERE host_key IN ('muse.ai', '.muse.ai')",
                    ) else {
                        return Vec::new();
                    };
                    let Ok(mapped) = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, Vec<u8>>(2)?,
                            r.get::<_, i64>(3)?,
                        ))
                    }) else {
                        return Vec::new();
                    };
                    mapped
                        .flatten()
                        .filter(|(_, _, _, exp)| *exp == 0 || *exp > now_us)
                        .map(|(h, n, v, _)| (h, n, v))
                        .collect()
                })();
                let _ = std::fs::remove_file(&tmp);
                if !rows.iter().any(|(_, n, _)| n == "hatch_sess") {
                    continue;
                }
                let Some(password) = keychain_password(item) else {
                    continue;
                };
                let mut key = [0u8; 16];
                let _ = pbkdf2::pbkdf2_hmac::<sha1::Sha1>(
                    password.as_bytes(),
                    b"saltysalt",
                    1003,
                    &mut key,
                );
                let mut parts = Vec::new();
                for (host, name, encrypted) in &rows {
                    if let Some(value) = decrypt_chromium_value(encrypted, &key, host) {
                        if !value.is_empty() {
                            parts.push(format!("{name}={value}"));
                        }
                    }
                }
                if parts.iter().any(|p| p.starts_with("hatch_sess=")) {
                    let profile_name = profile
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_string();
                    out.push(LoginCandidate {
                        browser: name.to_string(),
                        profile: profile_name,
                        cookies: parts.join("; "),
                        expiry_ms: 0,
                    });
                    break;
                }
            }
        }
    }
    out
}

#[cfg(target_os = "macos")]
fn export_chromium(only: Option<&str>) -> Option<(String, String)> {
    chromium_candidates(only)
        .into_iter()
        .next()
        .map(|c| (c.cookies, format!("{} ({})", c.browser, c.profile)))
}

#[cfg(not(target_os = "macos"))]
fn chromium_candidates(_only: Option<&str>) -> Vec<LoginCandidate> {
    Vec::new()
}

#[cfg(not(target_os = "macos"))]
fn export_chromium(_only: Option<&str>) -> Option<(String, String)> {
    None
}

/// Save a chosen candidate as the account login and verify it.
pub fn auth_use_candidate(account: &str, candidate: &LoginCandidate) -> io::Result<i32> {
    save_cookies(
        account,
        &candidate.cookies,
        &format!("{} ({})", candidate.browser, candidate.profile),
    )?;
    verify_login(account)
}

fn verify_login(account: &str) -> io::Result<i32> {
    eprintln!("verifying login with the gateway…");
    match Gateway::connect(account) {
        Ok(mut gw) => {
            let sessions = gw
                .call_json("sessions.list", &json!({}), None, None)
                .ok()
                .and_then(|v| v["sessions"].as_array().map(|a| a.len()))
                .unwrap_or(0);
            println!(
                "login OK — vm {} · {sessions} sessions. Run: origz",
                gw.vm_id
            );
            Ok(0)
        }
        Err(e) => {
            eprintln!(
                "cookies saved, but gateway verification failed: {e}\n\
                 Run: origz muse status --account {account}"
            );
            Ok(1)
        }
    }
}

pub fn auth_export(account: &str, browser: &str) -> io::Result<i32> {
    let found = match browser {
        "firefox" => export_firefox(),
        "chrome" | "brave" | "arc" | "edge" | "chromium" => export_chromium(Some(browser)),
        _ => {
            // Firefox first: plain cookies, no keychain prompt (muse-cli's
            // easiest route). Chromium on macOS needs Safe Storage approval.
            eprintln!("looking for a muse.ai login in Firefox…");
            export_firefox().or_else(|| {
                eprintln!("none in Firefox; checking Chromium browsers (macOS may ask for keychain access — click Allow)…");
                export_chromium(None)
            })
        }
    };
    let Some((cookies, source)) = found else {
        return Err(err(
            io::ErrorKind::NotFound,
            "no muse.ai login found in Firefox or a Chromium browser. \
             Log in at https://muse.ai/ in Firefox (any OS) or Chrome/Brave/Arc/Edge (macOS), \
             then run this again. Or save cookies by hand to the account's muse-cookies.txt.",
        ));
    };
    save_cookies(account, &cookies, &source)?;
    // Verify immediately, like muse-cli's status check after export.
    eprintln!("verifying login with the gateway…");
    match Gateway::connect(account) {
        Ok(mut gw) => {
            let sessions = gw
                .call_json("sessions.list", &json!({}), None, None)
                .ok()
                .and_then(|v| v["sessions"].as_array().map(|a| a.len()))
                .unwrap_or(0);
            println!(
                "login OK — vm {} · {sessions} sessions. Run: origz",
                gw.vm_id
            );
            Ok(0)
        }
        Err(e) => {
            eprintln!(
                "cookies saved, but gateway verification failed: {e}\n                 If you just logged in, wait a moment and run: origz muse status --account {account}"
            );
            Ok(1)
        }
    }
}

// ------------------------------------------------------------ HTTPS auth

#[allow(deprecated)]
fn install_crypto_provider() {
    // ring instead of aws-lc: cross-compiles to Darwin from Linux.
    let _ = rustls::crypto::ring::default_provider().install_default();
}

fn agent() -> ureq::Agent {
    install_crypto_provider();
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(10)))
        .http_status_as_error(false)
        .build()
        .into()
}

fn hatch_headers(
    req: ureq::RequestBuilder<ureq::typestate::WithBody>,
    cookies: &str,
    access_token: Option<&str>,
) -> ureq::RequestBuilder<ureq::typestate::WithBody> {
    let mut req = req
        .header("User-Agent", UA)
        .header("Referer", "https://muse.ai/")
        .header("Origin", "https://muse.ai")
        .header("Sec-Fetch-Site", "same-origin")
        .header("Sec-Fetch-Mode", "cors")
        .header("Sec-Fetch-Dest", "empty")
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .header("Cookie", cookies);
    if let Some(token) = access_token {
        req = req.header("Authorization", &format!("Bearer {token}"));
    }
    req
}

fn post_json(
    url: &str,
    cookies: &str,
    access_token: Option<&str>,
    body: &Value,
) -> io::Result<(u16, Value)> {
    let mut resp = hatch_headers(agent().post(url), cookies, access_token)
        .send_json(body)
        .map_err(|e| err(io::ErrorKind::ConnectionRefused, format!("{url}: {e}")))?;
    let status = resp.status().as_u16();
    let text = resp
        .body_mut()
        .read_to_string()
        .map_err(|e| err(io::ErrorKind::InvalidData, e.to_string()))?;
    let value = serde_json::from_str(&text).unwrap_or(Value::String(text));
    Ok((status, value))
}

fn fetch_access_token(cookies: &str) -> io::Result<String> {
    let (status, value) = post_json("https://muse.ai/api/auth/check", cookies, None, &json!({}))?;
    if status != 200 {
        return Err(err(
            io::ErrorKind::PermissionDenied,
            format!("auth/check -> {status} (cookies expired? re-export)"),
        ));
    }
    value["access_token"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| {
            err(
                io::ErrorKind::InvalidData,
                "auth/check returned no access_token",
            )
        })
}

fn fetch_session_info(cookies: &str) -> io::Result<Value> {
    let mut resp = agent()
        .get("https://muse.ai/api/session")
        .header("User-Agent", UA)
        .header("Referer", "https://muse.ai/")
        .header("Origin", "https://muse.ai")
        .header("Sec-Fetch-Site", "same-origin")
        .header("Sec-Fetch-Mode", "cors")
        .header("Sec-Fetch-Dest", "empty")
        .header("Accept", "application/json")
        .header("Cookie", cookies)
        .call()
        .map_err(|e| {
            err(
                io::ErrorKind::ConnectionRefused,
                format!("api/session: {e}"),
            )
        })?;
    let status = resp.status().as_u16();
    let text = resp
        .body_mut()
        .read_to_string()
        .map_err(|e| err(io::ErrorKind::InvalidData, e.to_string()))?;
    if status != 200 {
        return Err(err(
            io::ErrorKind::PermissionDenied,
            format!("api/session -> {status} (cookies expired? re-export)"),
        ));
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| err(io::ErrorKind::InvalidData, "api/session returned non-JSON"))?;
    if value.get("vm_id").is_none() {
        return Err(err(
            io::ErrorKind::Other,
            format!("VM unavailable ({value}); retry shortly"),
        ));
    }
    Ok(value)
}

fn fetch_hatch_token(cookies: &str, access_token: &str, vm_id: &str) -> io::Result<String> {
    let (status, value) = post_json(
        "https://muse.ai/api/hatch/token",
        cookies,
        Some(access_token),
        &json!({"vmAddress": format!("wss://{vm_id}.metaaivm.com/"), "vmName": vm_id}),
    )?;
    if status != 200 {
        return Err(err(
            io::ErrorKind::PermissionDenied,
            format!("hatch/token -> {status}"),
        ));
    }
    value["token"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| err(io::ErrorKind::InvalidData, "hatch/token returned no token"))
}

fn wake_vm(cookies: &str, access_token: &str, vm_id: &str) {
    let _ = post_json(
        "https://muse.ai/api/hatch/vm/wake",
        cookies,
        Some(access_token),
        &json!({"vm_id": vm_id, "retry_count": 0}),
    );
}

// ------------------------------------------------------- protobuf framing

fn put_varint(out: &mut Vec<u8>, mut v: u64) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            break;
        }
        out.push(b | 0x80);
    }
}

fn put_bytes(out: &mut Vec<u8>, field: u64, data: &[u8]) {
    put_varint(out, (field << 3) | 2);
    put_varint(out, data.len() as u64);
    out.extend_from_slice(data);
}

fn put_str(out: &mut Vec<u8>, field: u64, s: &str) {
    put_bytes(out, field, s.as_bytes());
}

fn put_int(out: &mut Vec<u8>, field: u64, v: i64) {
    put_varint(out, field << 3);
    put_varint(out, v as u64);
}

struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn varint(&mut self) -> Option<u64> {
        let mut result = 0u64;
        let mut shift = 0;
        loop {
            let b = *self.buf.get(self.pos)?;
            self.pos += 1;
            result |= ((b & 0x7f) as u64) << shift;
            if b & 0x80 == 0 {
                return Some(result);
            }
            shift += 7;
            if shift > 63 {
                return None;
            }
        }
    }

    /// Next (field, wire, varint value or bytes).
    fn next(&mut self) -> Option<(u64, u64, u64, &'a [u8])> {
        if self.pos >= self.buf.len() {
            return None;
        }
        let key = self.varint()?;
        let (field, wire) = (key >> 3, key & 7);
        match wire {
            0 => {
                let v = self.varint()?;
                Some((field, wire, v, &[]))
            }
            2 => {
                let n = self.varint()? as usize;
                let data = self.buf.get(self.pos..self.pos + n)?;
                self.pos += n;
                Some((field, wire, 0, data))
            }
            5 => {
                let data = self.buf.get(self.pos..self.pos + 4)?;
                self.pos += 4;
                Some((field, wire, 0, data))
            }
            1 => {
                let data = self.buf.get(self.pos..self.pos + 8)?;
                self.pos += 8;
                Some((field, wire, 0, data))
            }
            _ => None,
        }
    }
}

// ---------------------------------------------------------------- gateway

#[derive(Clone)]
struct Route {
    http: String,
    path: String,
    service: String,
    request_body_empty: bool,
    timeout_ms: Option<u64>,
}

fn routes() -> BTreeMap<String, Route> {
    let parsed: Value = serde_json::from_str(ROUTES_JSON).unwrap_or(Value::Null);
    let mut map = BTreeMap::new();
    if let Some(list) = parsed.as_array() {
        for entry in list {
            let Some(method) = entry["method"].as_str() else {
                continue;
            };
            map.insert(
                method.to_string(),
                Route {
                    http: entry["http"].as_str().unwrap_or("GET").to_string(),
                    path: entry["path"].as_str().unwrap_or("/").to_string(),
                    service: entry["service"].as_str().unwrap_or("daemon").to_string(),
                    request_body_empty: entry["requestBody"].as_str() == Some("empty"),
                    timeout_ms: entry["requestTimeoutMs"].as_u64(),
                },
            );
        }
    }
    map
}

fn service_id(service: &str) -> i64 {
    match service {
        "sentinel" => 1,
        "vault" => 2,
        "authd" => 3,
        "ssh_access" => 4,
        "yolk" => 5,
        _ => 0,
    }
}

fn url_encode(s: &str, safe_slash: bool) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            b'/' if safe_slash => out.push('/'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn uuid() -> String {
    let mut b = [0u8; 16];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        let _ = f.read_exact(&mut b);
    } else {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        b[..16].copy_from_slice(&n.to_le_bytes());
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0],
        b[1],
        b[2],
        b[3],
        b[4],
        b[5],
        b[6],
        b[7],
        b[8],
        b[9],
        b[10],
        b[11],
        b[12],
        b[13],
        b[14],
        b[15]
    )
}

type Ws = tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>;

pub struct Gateway {
    pub vm_id: String,
    ws: Ws,
    noise: snow::TransportState,
    stream: i64,
    chunks: BTreeMap<i64, BTreeMap<u32, Vec<u8>>>,
    routes: BTreeMap<String, Route>,
}

struct Frame {
    stream_id: i64,
    kind: u64, // 3 response, 4 body_chunk, 5 reset
    status: i64,
    body: Vec<u8>,
    end_body: bool,
    reset_reason: String,
}

impl Gateway {
    pub fn connect(account: &str) -> io::Result<Gateway> {
        install_crypto_provider();
        let cookies = load_cookies(account)?;
        let session = fetch_session_info(&cookies)?;
        let vm_id = std::env::var("ORIGZ_MUSE_VM_ID")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| session["vm_id"].as_str().map(str::to_string))
            .ok_or_else(|| err(io::ErrorKind::InvalidData, "api/session has no vm_id"))?;
        let access_token = fetch_access_token(&cookies)?;
        let hatch_token = fetch_hatch_token(&cookies, &access_token, &vm_id)?;
        let url = format!(
            "wss://{GATEWAY_HOST}/v1/noise?vm_id={}&auth_token={}&app_id=hatch-web",
            url_encode(&vm_id, false),
            url_encode(&hatch_token, false)
        );
        // A sleeping VM answers 502/503/504 until woken; retry briefly.
        let mut ws = None;
        let mut last_err = String::new();
        for attempt in 0..3 {
            match tungstenite::connect(&url) {
                Ok((socket, _)) => {
                    ws = Some(socket);
                    break;
                }
                Err(e) => {
                    last_err = e.to_string();
                    if attempt == 0 {
                        wake_vm(&cookies, &access_token, &vm_id);
                    }
                    std::thread::sleep(Duration::from_secs(2 + attempt));
                }
            }
        }
        let mut ws = ws.ok_or_else(|| {
            err(
                io::ErrorKind::ConnectionRefused,
                format!("gateway websocket failed: {last_err}"),
            )
        })?;
        if let tungstenite::stream::MaybeTlsStream::Rustls(stream) = ws.get_mut() {
            let _ = stream.sock.set_read_timeout(Some(Duration::from_secs(5)));
        } else if let tungstenite::stream::MaybeTlsStream::Plain(stream) = ws.get_mut() {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        }
        // Noise XX initiator, empty payloads.
        let params: snow::params::NoiseParams = "Noise_XX_25519_AESGCM_SHA256"
            .parse()
            .map_err(|e| err(io::ErrorKind::InvalidData, format!("noise params: {e}")))?;
        let builder = snow::Builder::new(params);
        let keypair = builder
            .generate_keypair()
            .map_err(|e| err(io::ErrorKind::Other, format!("noise keypair: {e}")))?;
        let mut handshake = builder
            .local_private_key(&keypair.private)
            .map_err(|e| err(io::ErrorKind::Other, format!("noise key: {e}")))?
            .build_initiator()
            .map_err(|e| err(io::ErrorKind::Other, format!("noise initiator: {e}")))?;
        let mut buf = vec![0u8; 65535];
        let n = handshake
            .write_message(&[], &mut buf)
            .map_err(|e| err(io::ErrorKind::Other, format!("noise msg1: {e}")))?;
        ws.send(tungstenite::Message::Binary(buf[..n].to_vec().into()))
            .map_err(|e| err(io::ErrorKind::ConnectionAborted, e.to_string()))?;
        let msg2 = loop {
            match ws.read() {
                Ok(tungstenite::Message::Binary(data)) => break data.to_vec(),
                Ok(_) => continue,
                Err(e) => {
                    return Err(err(
                        io::ErrorKind::ConnectionAborted,
                        format!("noise msg2: {e}"),
                    ));
                }
            }
        };
        handshake
            .read_message(&msg2, &mut buf)
            .map_err(|e| err(io::ErrorKind::InvalidData, format!("noise read msg2: {e}")))?;
        let n = handshake
            .write_message(&[], &mut buf)
            .map_err(|e| err(io::ErrorKind::Other, format!("noise msg3: {e}")))?;
        ws.send(tungstenite::Message::Binary(buf[..n].to_vec().into()))
            .map_err(|e| err(io::ErrorKind::ConnectionAborted, e.to_string()))?;
        let noise = handshake
            .into_transport_mode()
            .map_err(|e| err(io::ErrorKind::Other, format!("noise transport: {e}")))?;
        Ok(Gateway {
            vm_id,
            ws,
            noise,
            stream: 1,
            chunks: BTreeMap::new(),
            routes: routes(),
        })
    }

    fn send_envelope(&mut self, service: i64, frame: &[u8]) -> io::Result<()> {
        let mut outer = Vec::new();
        put_int(&mut outer, 1, service);
        put_bytes(&mut outer, 2, frame);
        let mut chunk_id_bytes = [0u8; 8];
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            let _ = f.read_exact(&mut chunk_id_bytes);
        }
        let mut transport = Vec::new();
        put_int(&mut transport, 1, i64::from_le_bytes(chunk_id_bytes));
        put_int(&mut transport, 2, 0);
        put_int(&mut transport, 3, 1);
        put_bytes(&mut transport, 4, &outer);
        let mut encrypted = vec![0u8; transport.len() + 16];
        let n = self
            .noise
            .write_message(&transport, &mut encrypted)
            .map_err(|e| err(io::ErrorKind::Other, format!("noise encrypt: {e}")))?;
        self.ws
            .send(tungstenite::Message::Binary(encrypted[..n].to_vec().into()))
            .map_err(|e| err(io::ErrorKind::ConnectionAborted, e.to_string()))
    }

    fn read_frame(&mut self, deadline: Instant) -> io::Result<Frame> {
        loop {
            if Instant::now() >= deadline {
                return Err(err(io::ErrorKind::TimedOut, "gateway response timed out"));
            }
            let data = loop {
                match self.ws.read() {
                    Ok(tungstenite::Message::Binary(data)) => break data.to_vec(),
                    Ok(tungstenite::Message::Ping(payload)) => {
                        let _ = self.ws.send(tungstenite::Message::Pong(payload));
                    }
                    Ok(_) => continue,
                    Err(e) => {
                        return Err(err(
                            io::ErrorKind::ConnectionAborted,
                            format!("gateway read: {e}"),
                        ));
                    }
                }
            };
            let mut plain = vec![0u8; data.len()];
            let n = self
                .noise
                .read_message(&data, &mut plain)
                .map_err(|e| err(io::ErrorKind::InvalidData, format!("noise decrypt: {e}")))?;
            plain.truncate(n);
            // NoiseTransportFrame{chunk_id, chunk_index, total_chunks, payload}
            let mut reader = Reader {
                buf: &plain,
                pos: 0,
            };
            let (mut chunk_id, mut chunk_index, mut total, mut payload) =
                (0i64, 0u32, 1u32, Vec::new());
            while let Some((field, _wire, v, bytes)) = reader.next() {
                match field {
                    1 => chunk_id = v as i64,
                    2 => chunk_index = v as u32,
                    3 => total = v as u32,
                    4 => payload = bytes.to_vec(),
                    _ => {}
                }
            }
            let payload = if total <= 1 {
                payload
            } else {
                let parts = self.chunks.entry(chunk_id).or_default();
                parts.insert(chunk_index, payload);
                if (0..total).all(|i| parts.contains_key(&i)) {
                    let parts = self.chunks.remove(&chunk_id).unwrap_or_default();
                    parts.into_values().collect::<Vec<_>>().concat()
                } else {
                    continue;
                }
            };
            // ServiceResponse{payload = ServiceFrame bytes}
            let mut reader = Reader {
                buf: &payload,
                pos: 0,
            };
            let mut frame_bytes = Vec::new();
            while let Some((field, _wire, _v, bytes)) = reader.next() {
                if field == 1 {
                    frame_bytes = bytes.to_vec();
                }
            }
            return Ok(parse_frame(&frame_bytes));
        }
    }

    fn open(
        &mut self,
        method: &str,
        path_params: &Value,
        body: Option<&Value>,
        query: Option<&Value>,
    ) -> io::Result<(i64, Route)> {
        let route = self.routes.get(method).cloned().ok_or_else(|| {
            err(
                io::ErrorKind::NotFound,
                format!("unknown gateway method '{method}' (try: origz muse raw <method>)"),
            )
        })?;
        let mut path = route.path.clone();
        if let Some(params) = path_params.as_object() {
            for (k, v) in params {
                let value = value_string(v);
                path = path.replace(
                    &format!("{{*{k}}}"),
                    &url_encode(value.trim_start_matches('/'), true),
                );
                path = path.replace(&format!("{{{k}}}"), &url_encode(&value, false));
            }
        }
        if path.contains('{') {
            return Err(err(
                io::ErrorKind::InvalidInput,
                format!("missing path parameter for {method}: {path}"),
            ));
        }
        if let Some(query) = query.and_then(|q| q.as_object()) {
            let mut pairs = Vec::new();
            for (k, v) in query {
                match v {
                    Value::Null => {}
                    Value::Array(items) => {
                        for item in items {
                            pairs.push(format!(
                                "{}={}",
                                url_encode(k, false),
                                url_encode(&value_string(item), false)
                            ));
                        }
                    }
                    _ => pairs.push(format!(
                        "{}={}",
                        url_encode(k, false),
                        url_encode(&value_string(v), false)
                    )),
                }
            }
            if !pairs.is_empty() {
                path.push(if path.contains('?') { '&' } else { '?' });
                path.push_str(&pairs.join("&"));
            }
        }
        let raw: Vec<u8> = if route.request_body_empty {
            Vec::new()
        } else {
            match body {
                Some(v) => serde_json::to_vec(v).unwrap_or_default(),
                None => Vec::new(),
            }
        };
        // ApplicationRequest{verb, path, headers, body, end_body}
        let mut req = Vec::new();
        put_str(&mut req, 1, &route.http);
        put_str(&mut req, 2, &path);
        let mut header = Vec::new();
        put_str(&mut header, 1, "x-request-id");
        put_str(&mut header, 2, &uuid());
        put_bytes(&mut req, 3, &header);
        if !raw.is_empty() {
            let mut header = Vec::new();
            put_str(&mut header, 1, "content-type");
            put_str(&mut header, 2, "application/json");
            put_bytes(&mut req, 3, &header);
        }
        put_bytes(&mut req, 4, &raw);
        put_int(&mut req, 5, 1);
        // ServiceFrame{stream_id, request}
        let sid = self.stream;
        self.stream += 1;
        let mut frame = Vec::new();
        put_int(&mut frame, 1, sid);
        put_bytes(&mut frame, 2, &req);
        self.send_envelope(service_id(&route.service), &frame)?;
        Ok((sid, route))
    }

    pub fn request(
        &mut self,
        method: &str,
        path_params: &Value,
        body: Option<&Value>,
        query: Option<&Value>,
        timeout: Option<Duration>,
    ) -> io::Result<Vec<u8>> {
        // GET routes take params as query, like the web client.
        let route_http = self
            .routes
            .get(method)
            .map(|r| r.http.clone())
            .unwrap_or_default();
        #[allow(unused_assignments)]
        let (mut body, mut query_owned): (Option<&Value>, Value) = (body, Value::Null);
        let query = if route_http == "GET" && body.is_some() {
            let mut merged = body.cloned().unwrap_or(json!({}));
            if let (Some(m), Some(q)) = (merged.as_object_mut(), query.and_then(|q| q.as_object()))
            {
                for (k, v) in q {
                    m.insert(k.clone(), v.clone());
                }
            }
            query_owned = merged;
            body = None;
            Some(&query_owned)
        } else {
            query
        };
        let (sid, route) = self.open(method, path_params, body, query)?;
        let timeout =
            timeout.unwrap_or_else(|| Duration::from_millis(route.timeout_ms.unwrap_or(30_000)));
        let deadline = Instant::now() + timeout;
        let mut status: Option<i64> = None;
        let mut out = Vec::new();
        let mut done = false;
        while Instant::now() < deadline && !done {
            let frame = self.read_frame(deadline)?;
            if frame.stream_id != sid {
                continue;
            }
            match frame.kind {
                3 => {
                    status = Some(frame.status);
                    out.extend_from_slice(&frame.body);
                    done = frame.end_body;
                }
                4 if status.is_some() => {
                    out.extend_from_slice(&frame.body);
                    done = frame.end_body;
                }
                5 => {
                    return Err(err(
                        io::ErrorKind::ConnectionAborted,
                        format!("stream reset: {}", frame.reset_reason),
                    ));
                }
                _ => {}
            }
        }
        let Some(status) = status else {
            return Err(err(
                io::ErrorKind::TimedOut,
                format!("no response for {method}"),
            ));
        };
        if !(200..300).contains(&status) {
            return Err(err(
                io::ErrorKind::Other,
                format!(
                    "gateway {method} -> {status}: {}",
                    String::from_utf8_lossy(&out[..out.len().min(500)])
                ),
            ));
        }
        if !done {
            return Err(err(
                io::ErrorKind::TimedOut,
                format!("{method} response did not finish"),
            ));
        }
        Ok(out)
    }

    pub fn call_json(
        &mut self,
        method: &str,
        path_params: &Value,
        body: Option<&Value>,
        query: Option<&Value>,
    ) -> io::Result<Value> {
        let raw = self.request(method, path_params, body, query, None)?;
        if raw.is_empty() {
            return Ok(json!({}));
        }
        let value: Value = serde_json::from_slice(&raw).map_err(|_| {
            err(
                io::ErrorKind::InvalidData,
                format!(
                    "non-JSON response: {}",
                    String::from_utf8_lossy(&raw[..raw.len().min(200)])
                ),
            )
        })?;
        if value.get("ok") == Some(&Value::Bool(false)) {
            return Err(err(
                io::ErrorKind::Other,
                format!("api error: {}", value["error"]),
            ));
        }
        Ok(match value.get("result") {
            Some(result) => result.clone(),
            None => value,
        })
    }
}

fn value_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        _ => v.to_string(),
    }
}

fn parse_frame(bytes: &[u8]) -> Frame {
    let mut frame = Frame {
        stream_id: 0,
        kind: 0,
        status: 0,
        body: Vec::new(),
        end_body: false,
        reset_reason: String::new(),
    };
    let mut reader = Reader { buf: bytes, pos: 0 };
    while let Some((field, _wire, v, data)) = reader.next() {
        match field {
            1 => frame.stream_id = v as i64,
            3..=5 => {
                frame.kind = field;
                let mut inner = Reader { buf: data, pos: 0 };
                while let Some((f, _w, iv, idata)) = inner.next() {
                    match (field, f) {
                        (3, 1) => frame.status = iv as i64,
                        (3, 3) => frame.body = idata.to_vec(),
                        (3, 4) => frame.end_body = iv != 0,
                        (4, 1) => frame.body = idata.to_vec(),
                        (4, 2) => frame.end_body = iv != 0,
                        (5, 2) => frame.reset_reason = String::from_utf8_lossy(idata).to_string(),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    frame
}

// ---------------------------------------------------------------- commands

fn node_id(account: &str) -> String {
    let path = cookies_path(account).with_file_name("muse-node-id.txt");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let existing = existing.trim().to_string();
        if !existing.is_empty() {
            return existing;
        }
    }
    let id = uuid();
    let _ = std::fs::write(&path, format!("{id}\n"));
    id
}

fn print_json(value: &Value) {
    println!(
        "{}",
        serde_json::to_string_pretty(value).unwrap_or_default()
    );
}

fn history_events(gw: &mut Gateway, thread: Option<&str>, limit: u64) -> io::Result<Vec<Value>> {
    let mut params = json!({"limit": limit});
    if let Some(thread) = thread {
        params["session_id"] = json!(thread);
    }
    let value = gw.call_json("chat.history", &json!({}), Some(&params), None)?;
    Ok(value["chat_events"].as_array().cloned().unwrap_or_default())
}

fn event_text(event: &Value) -> String {
    event["payload"]["display_text"]
        .as_str()
        .or_else(|| event["display_text"].as_str())
        .or_else(|| event["text"].as_str())
        .unwrap_or("")
        .to_string()
}

fn is_reply(event: &Value, baseline: i64) -> bool {
    let seq = event["seq"].as_i64().unwrap_or(0);
    if seq <= baseline {
        return false;
    }
    let name = event["event_name"].as_str().unwrap_or("");
    let role = event["role"].as_str().unwrap_or("");
    if name != "message.assistant" && role != "assistant" {
        return false;
    }
    // Proactive pushes quote themselves; genuine replies don't.
    let reply_to = event["reply_to_message_id"].as_str().unwrap_or("");
    let id = event["id"]
        .as_str()
        .or_else(|| event["message_id"].as_str())
        .unwrap_or("");
    reply_to.is_empty() || reply_to != id
}

/// Send to the main chat (or a side chat) and wait for the reply by
/// polling history — the same approach muse-cli uses.
static GATEWAY_CACHE: std::sync::Mutex<Option<std::collections::HashMap<String, Gateway>>> =
    std::sync::Mutex::new(None);

/// Reuse one gateway connection per account: auth + session + hatch token
/// + Noise handshake happen once, not on every action.
fn with_gateway<T>(account: &str, f: impl FnOnce(&mut Gateway) -> io::Result<T>) -> io::Result<T> {
    let cached = {
        let mut guard = GATEWAY_CACHE.lock().unwrap();
        guard.get_or_insert_with(Default::default).remove(account)
    };
    let mut gw = match cached {
        Some(gw) => gw,
        None => Gateway::connect(account)?,
    };
    match f(&mut gw) {
        Ok(value) => {
            let mut guard = GATEWAY_CACHE.lock().unwrap();
            guard
                .get_or_insert_with(Default::default)
                .insert(account.to_string(), gw);
            Ok(value)
        }
        Err(e) => Err(e), // drop broken connection; next call reconnects
    }
}

pub fn send_wait(
    account: &str,
    text: &str,
    thread: Option<&str>,
    wait_secs: u64,
) -> io::Result<Value> {
    with_gateway(account, |gw| {
        send_wait_on(gw, account, text, thread, wait_secs)
    })
}

fn send_wait_on(
    gw: &mut Gateway,
    account: &str,
    text: &str,
    thread: Option<&str>,
    wait_secs: u64,
) -> io::Result<Value> {
    let baseline = history_events(gw, thread, 1)?
        .iter()
        .map(|e| e["seq"].as_i64().unwrap_or(0))
        .max()
        .unwrap_or(0);
    let mut params = json!({
        "items": [{"type": "text", "text": text}],
        "node_id": node_id(account),
        "capabilities": {}
    });
    if let Some(thread) = thread {
        params["session_id"] = json!(thread);
    }
    let (sid, _route) = gw.open("chat.stream", &json!({}), Some(&params), None)?;
    if wait_secs == 0 {
        return Ok(json!({"sent": true, "stream": sid,
                         "note": "fire-and-forget; check `origz muse history`"}));
    }
    let deadline = Instant::now() + Duration::from_secs(wait_secs);
    while Instant::now() < deadline {
        if let Ok(events) = history_events(gw, thread, 10) {
            let mut sorted = events;
            sorted.sort_by_key(|e| e["seq"].as_i64().unwrap_or(0));
            for event in &sorted {
                if is_reply(event, baseline) {
                    return Ok(json!({
                        "sent": true,
                        "stream": sid,
                        "reply": {
                            "seq": event["seq"],
                            "text": event_text(event),
                            "event": event,
                        }
                    }));
                }
            }
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    Ok(json!({"sent": true, "stream": sid,
              "note": format!("no assistant reply within {wait_secs}s; check `origz muse history`")}))
}

pub enum MuseCmd {
    AuthExport {
        browser: String,
        profile: Option<String>,
    },
    AuthList,
    Status,
    Threads,
    History {
        thread: Option<String>,
        limit: u64,
    },
    Send {
        text: String,
        thread: Option<String>,
        wait: u64,
    },
    Feed {
        limit: u64,
    },
    Goals,
    Ideas,
    Tasks,
    Spaces,
    Wake,
    Raw {
        method: String,
        body: String,
    },
}

pub fn run(cfg: &Config, account: &str, cmd: MuseCmd) -> io::Result<i32> {
    if !cfg.accounts.contains_key(account) {
        // One-command login: create the slot on first use.
        let mut cfg = cfg.clone();
        cfg.accounts.insert(
            account.to_string(),
            store::Account {
                provider: "muse".into(),
                runtime: "wrap".into(),
                dir: None,
                env: Default::default(),
            },
        );
        if cfg.default.is_none() {
            cfg.default = Some(account.to_string());
        }
        store::save(&cfg)?;
        eprintln!("created account slot {account}");
    }
    match cmd {
        MuseCmd::AuthExport { browser, profile } => {
            if let Some(profile) = profile {
                let candidates = login_candidates();
                let Some(candidate) = candidates.iter().find(|c| {
                    c.profile.to_lowercase().contains(&profile.to_lowercase())
                        && (browser == "auto" || c.browser == browser)
                }) else {
                    eprintln!("no profile matching {profile:?}; available:");
                    for c in &candidates {
                        eprintln!("  {}", c.label());
                    }
                    return Ok(1);
                };
                auth_use_candidate(account, candidate)
            } else {
                auth_export(account, &browser)
            }
        }
        MuseCmd::AuthList => {
            let candidates = login_candidates();
            if candidates.is_empty() {
                println!("no muse.ai login found in any browser profile");
            }
            for (i, c) in candidates.iter().enumerate() {
                println!("{}. {}", i + 1, c.label());
            }
            Ok(0)
        }
        MuseCmd::Send { text, thread, wait } => {
            let result = send_wait(account, &text, thread.as_deref(), wait)?;
            print_json(&result);
            Ok(0)
        }
        MuseCmd::Wake => {
            let cookies = load_cookies(account)?;
            let session = fetch_session_info(&cookies)?;
            let vm_id = session["vm_id"].as_str().unwrap_or_default().to_string();
            let access = fetch_access_token(&cookies)?;
            wake_vm(&cookies, &access, &vm_id);
            print_json(&json!({"wake": true, "vm_id": vm_id}));
            Ok(0)
        }
        cmd => {
            let mut gw = Gateway::connect(account)?;
            let value = match cmd {
                MuseCmd::Status => {
                    let threads = gw
                        .call_json("sessions.list", &json!({}), None, None)
                        .unwrap_or(json!({}));
                    json!({
                        "account": account,
                        "vm_id": gw.vm_id,
                        "sessions": threads,
                    })
                }
                MuseCmd::Threads => gw.call_json("sessions.list", &json!({}), None, None)?,
                MuseCmd::History { thread, limit } => {
                    json!({"chat_events": history_events(&mut gw, thread.as_deref(), limit)?})
                }
                MuseCmd::Feed { limit } => gw.call_json(
                    "feed.list",
                    &json!({}),
                    Some(&json!({"limit": limit})),
                    None,
                )?,
                MuseCmd::Goals => gw.call_json("goals.list", &json!({}), None, None)?,
                MuseCmd::Ideas => gw
                    .call_json("api.idea-cards.list", &json!({}), None, None)
                    .or_else(|_| gw.call_json("ideas.list", &json!({}), None, None))?,
                MuseCmd::Tasks => gw.call_json("tasks.list", &json!({}), None, None)?,
                MuseCmd::Spaces => gw.call_json("spaces.list", &json!({}), None, None)?,
                MuseCmd::Raw { method, body } => {
                    let body: Value = serde_json::from_str(&body).map_err(|e| {
                        err(
                            io::ErrorKind::InvalidInput,
                            format!("--body is not JSON: {e}"),
                        )
                    })?;
                    gw.call_json(&method, &body, Some(&body), None)?
                }
                _ => unreachable!(),
            };
            print_json(&value);
            Ok(0)
        }
    }
}

// ---------------------------------------------------------- TUI helpers

/// Side chats for the TUI sidebar: (session_id, title, pinned).
pub fn threads(account: &str) -> io::Result<Vec<(String, String, bool)>> {
    with_gateway(account, |gw| {
        let value = gw.call_json("sessions.list", &json!({}), None, None)?;
        let mut out = Vec::new();
        if let Some(list) = value["sessions"].as_array() {
            for s in list {
                if s["archived"].as_bool().unwrap_or(false) {
                    continue;
                }
                let id = s["session_id"].as_str().unwrap_or_default().to_string();
                let title = s["title"]
                    .as_str()
                    .filter(|t| !t.is_empty())
                    .unwrap_or("(untitled)")
                    .to_string();
                out.push((id, title, s["pinned"].as_bool().unwrap_or(false)));
            }
        }
        out.sort_by_key(|(_, _, pinned)| !pinned);
        Ok(out)
    })
}

pub fn start_session(account: &str, title: Option<&str>) -> io::Result<String> {
    with_gateway(account, |gw| {
        let res = gw.call_json(
            "session.start",
            &json!({}),
            Some(&json!({"method": "/api/session/start",
                      "params": {"origin": "fresh", "lifecycle": "persistent"}})),
            None,
        )?;
        let sid = res["session_id"]
            .as_str()
            .or_else(|| res["id"].as_str())
            .unwrap_or_default()
            .to_string();
        if let (Some(title), false) = (title, sid.is_empty()) {
            let _ = gw.call_json(
                "session.rename",
                &json!({}),
                Some(&json!({"session_id": sid, "title": title})),
                None,
            );
        }
        Ok(sid)
    })
}

/// Transcript lines for a thread (or main chat): (role, text).
pub fn history_lines(
    account: &str,
    thread: Option<&str>,
    limit: u64,
) -> io::Result<Vec<(String, String)>> {
    with_gateway(account, |gw| {
        let events = history_events(gw, thread, limit)?;
        let mut out = Vec::new();
        for e in &events {
            let text = event_text(e);
            if text.is_empty() {
                continue;
            }
            let role = e["payload"]["role"]
                .as_str()
                .or_else(|| e["event_name"].as_str())
                .unwrap_or("assistant")
                .replace("message.", "");
            out.push((role, text));
        }
        Ok(out)
    })
}

/// One-line summaries for the TUI panels (Feed/Goals/Ideas/Tasks/Mail/Files).
pub fn panel_lines(account: &str, kind: &str) -> io::Result<Vec<String>> {
    with_gateway(account, |gw| {
        let (method, body): (&str, Option<Value>) = match kind {
            "Feed" => ("feed.list", Some(json!({"limit": 20}))),
            "Goals" => ("goals.list", None),
            "Ideas" => ("api.idea-cards.list", None),
            "Tasks" => ("tasks.list", None),
            "Mail" => ("email.threads.list", None),
            "Files" => {
                return Ok(vec![
                    "Files arrive in chat replies; use `origz muse history` to list them.".into(),
                ]);
            }
            _ => ("sessions.list", None),
        };
        let value = gw.call_json(method, &json!({}), body.as_ref(), None)?;
        Ok(summarize(&value))
    })
}

fn summarize(value: &Value) -> Vec<String> {
    let list = [
        "units",
        "goals",
        "cards",
        "ideas",
        "schedules",
        "data",
        "sessions",
        "spaces",
    ]
    .iter()
    .find_map(|k| value[*k].as_array())
    .or_else(|| value.as_array());
    match list {
        Some(items) if !items.is_empty() => items
            .iter()
            .map(|item| {
                let title = ["title", "name", "headline", "subject", "display_name", "id"]
                    .iter()
                    .find_map(|k| item[*k].as_str())
                    .unwrap_or("(item)");
                let extra = ["status", "cadence", "summary", "snippet"]
                    .iter()
                    .find_map(|k| item[*k].as_str())
                    .unwrap_or("");
                if extra.is_empty() {
                    format!("• {title}")
                } else {
                    format!("• {title} — {extra}")
                }
            })
            .collect(),
        _ => serde_json::to_string_pretty(value)
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cookie_formats() {
        assert_eq!(
            parse_cookies("hatch_sess=abc; datr=xyz").unwrap(),
            "hatch_sess=abc; datr=xyz"
        );
        assert_eq!(
            parse_cookies(r#"{"hatch_sess":"abc"}"#).unwrap(),
            "hatch_sess=abc"
        );
        let jar = "#HttpOnly_muse.ai\tTRUE\t/\tTRUE\t0\thatch_sess\tabc\n\
                   example.com\tTRUE\t/\tTRUE\t0\tother\tno\n";
        assert_eq!(parse_cookies(jar).unwrap(), "hatch_sess=abc");
    }

    #[test]
    fn routes_table_loaded() {
        let map = routes();
        assert!(map.len() > 400, "routes: {}", map.len());
        assert_eq!(map["chat.stream"].http, "POST");
        assert_eq!(map["chat.history"].path, "/chat/history");
    }

    #[test]
    fn protobuf_frame_roundtrip() {
        // ApplicationResponse{status:200, body:"hi", end_body:true} in ServiceFrame{stream_id:7}
        let mut resp = Vec::new();
        put_int(&mut resp, 1, 200);
        put_bytes(&mut resp, 3, b"hi");
        put_int(&mut resp, 4, 1);
        let mut frame = Vec::new();
        put_int(&mut frame, 1, 7);
        put_bytes(&mut frame, 3, &resp);
        let parsed = parse_frame(&frame);
        assert_eq!(parsed.stream_id, 7);
        assert_eq!(parsed.status, 200);
        assert_eq!(parsed.body, b"hi");
        assert!(parsed.end_body);
    }
}
