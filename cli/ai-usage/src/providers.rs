//! One fetcher per provider. Each mirrors the T3 Code reader named in its
//! section and returns a `Report`, or a `Failure` shown as "unavailable".
//! Every report carries a fingerprint of the signed-in account, so readings
//! from several machines can be matched up without revealing who it is.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::Read;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Local, Months, TimeZone, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::report::{Report, Window, ago, fingerprint, until};

type Res<T> = Result<T, String>;

/// Why a provider has no reading.
#[derive(Debug)]
pub struct Failure {
    pub message: String,
    /// False when this machine simply has no sign-in for the provider.
    pub signed_in: bool,
}

impl Failure {
    fn signed_out(message: impl Into<String>) -> Self {
        Failure { message: message.into(), signed_in: false }
    }
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Failure { message, signed_in: true }
    }
}

impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        message.to_string().into()
    }
}

type Probe = fn() -> Vec<Report>;

pub fn failed(provider: &str, f: Failure) -> Report {
    Report { provider: provider.into(), error: Some(f.message), signed_in: f.signed_in, ..Default::default() }
}

fn single(provider: &str, result: Result<Report, Failure>) -> Vec<Report> {
    vec![result.unwrap_or_else(|f| failed(provider, f))]
}

const HOUR: i64 = 3600;
const WEEK: i64 = 7 * 24 * HOUR;

pub const PROVIDERS: [(&str, Probe); 5] = [
    ("Claude", claude),
    ("Codex", codex),
    ("Antigravity", || single("Antigravity", antigravity())),
    ("ChatLLM", || single("ChatLLM", abacus())),
    ("Zed", || single("Zed", zed())),
];

// ---------- HTTP and parsing helpers ----------

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(15)))
        .max_redirects(0)
        .build()
        .into()
}

fn read_json(result: Result<ureq::http::Response<ureq::Body>, ureq::Error>) -> Res<Value> {
    match result {
        Ok(mut resp) => resp
            .body_mut()
            .read_json::<Value>()
            .map_err(|e| format!("bad JSON: {e}")),
        Err(ureq::Error::StatusCode(code)) => Err(format!("HTTP {code}")),
        Err(e) => Err(e.to_string()),
    }
}

fn get_json(url: &str, headers: &[(&str, &str)]) -> Res<Value> {
    let mut req = agent().get(url);
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    read_json(req.call())
}

/// Runs two requests at once.
fn both<A: Send, B: Send>(a: impl FnOnce() -> Res<A> + Send, b: impl FnOnce() -> Res<B> + Send) -> (Res<A>, Res<B>) {
    std::thread::scope(|s| {
        let second = s.spawn(b);
        let first = a();
        (first, second.join().unwrap_or_else(|_| Err("request panicked".into())))
    })
}

fn parse_time(v: &Value) -> Option<DateTime<Utc>> {
    match v {
        Value::String(s) => DateTime::parse_from_rfc3339(s)
            .ok()
            .map(|t| t.with_timezone(&Utc)),
        Value::Number(n) => n
            .as_i64()
            .filter(|&s| s > 0)
            .and_then(|s| Utc.timestamp_opt(s, 0).single()),
        _ => None,
    }
}

fn home() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_default())
}

fn non_empty(val: Option<&str>) -> Option<&str> {
    val.map(str::trim).filter(|v| !v.is_empty())
}

fn cache_dir() -> PathBuf {
    cache_dir_for(cfg!(target_os = "macos"), std::env::var("XDG_CACHE_HOME").ok().as_deref(), &home())
}

fn cache_dir_for(is_macos: bool, xdg_cache_home: Option<&str>, home: &Path) -> PathBuf {
    if is_macos {
        home.join("Library/Caches/ai-usage")
    } else {
        non_empty(xdg_cache_home)
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".cache"))
            .join("ai-usage")
    }
}

/// T3 Code's base directory (`$T3CODE_HOME`, parent of `$T3_USERDATA`, else `~/.t3-personal` or `~/.t3`).
fn t3_base_dir() -> Option<PathBuf> {
    t3_base_dir_from(
        std::env::var("T3_USERDATA").ok().as_deref(),
        std::env::var("T3CODE_HOME").ok().as_deref(),
        &home(),
    )
}

fn t3_base_dir_from(t3_userdata: Option<&str>, t3code_home: Option<&str>, home: &Path) -> Option<PathBuf> {
    if let Some(dir) = non_empty(t3code_home) {
        return Some(PathBuf::from(dir));
    }
    if let Some(dir) = non_empty(t3_userdata) {
        return Path::new(dir).parent().map(Path::to_path_buf);
    }
    [".t3-personal", ".t3"].iter().map(|p| home.join(p)).find(|p| p.is_dir())
}

/// T3 Code's userdata directory: `$T3_USERDATA`, `$T3CODE_HOME/userdata`, else the personal or stock build.
fn t3_userdata() -> Option<PathBuf> {
    t3_userdata_from(
        std::env::var("T3_USERDATA").ok().as_deref(),
        std::env::var("T3CODE_HOME").ok().as_deref(),
        &home(),
    )
}

fn t3_userdata_from(t3_userdata: Option<&str>, t3code_home: Option<&str>, home: &Path) -> Option<PathBuf> {
    if let Some(dir) = non_empty(t3_userdata) {
        return Some(PathBuf::from(dir));
    }
    if let Some(dir) = non_empty(t3code_home) {
        return Some(PathBuf::from(dir).join("userdata"));
    }
    [".t3-personal/userdata", ".t3/userdata"]
        .iter()
        .map(|p| home.join(p))
        .find(|p| p.is_dir())
}

/// A secret T3 stores in plaintext under `userdata/secrets/`.
fn t3_secret(file: &str) -> Res<Option<String>> {
    match t3_userdata() {
        Some(userdata) => t3_secret_in(&userdata, file),
        None => Ok(None),
    }
}

/// `None` when the secret file is missing or empty; any other read failure is an error.
fn t3_secret_in(userdata: &Path, file: &str) -> Res<Option<String>> {
    let path = userdata.join("secrets").join(file);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("could not read {}: {e}", path.display())),
    };
    let text = text.trim().to_string();
    Ok((!text.is_empty()).then_some(text))
}

fn env_or_t3_secret(var: &str, file: &str) -> Res<Option<String>> {
    match std::env::var(var).ok().filter(|v| !v.trim().is_empty()) {
        Some(v) => Ok(Some(v)),
        None => t3_secret(file),
    }
}

/// A credential file's text. Only a missing file means "not signed in";
/// a file that exists but cannot be read is a real failure.
fn read_credential(path: &Path, missing: &str) -> Result<String, Failure> {
    std::fs::read_to_string(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => Failure::signed_out(missing),
        _ => format!("could not read {}: {e}", path.display()).into(),
    })
}

/// `security` exits 44 when the keychain has no such item; anything else
/// (a locked keychain, a denied prompt) is a real failure.
fn keychain_failure(code: Option<i32>) -> Failure {
    match code {
        Some(44) => Failure::signed_out("no Claude Code login in the keychain"),
        Some(c) => format!("could not read the keychain (`security` exit {c})").into(),
        None => "could not read the keychain (`security` was killed)".into(),
    }
}

fn duration_label(secs: i64) -> &'static str {
    match secs {
        s if s >= 30 * 24 * HOUR => "Monthly",
        s if s >= WEEK => "Weekly",
        _ => "Session (5h)",
    }
}

/// `Limit reset credits: 2 (details) · next expires in 3h 2m (Oct 22 12:00)`;
/// says so when the provider does not report an expiry.
fn reset_credit_note(count: i64, details: &[String], expires_at: Option<DateTime<Utc>>) -> String {
    let mut note = format!("Limit reset credits: {count}");
    if !details.is_empty() {
        note.push_str(&format!(" ({})", details.join("; ")));
    }
    match expires_at {
        Some(t) => note.push_str(&format!(
            " · next expires in {} ({})",
            until(t),
            t.with_timezone(&Local).format("%b %-d %H:%M")
        )),
        None => note.push_str(" · expiry not reported"),
    }
    note
}

// ---------- Claude (claudeUsageLimits.ts, claudeResetCredits.ts) ----------

/// Gap in remaining weekly percentage points between the overall and a
/// model's own weekly limit before suggesting a change in that model's use.
const MODEL_ADVICE_GAP: f64 = 20.0;

fn claude_config_dir_from(claude_config_dir: Option<&str>, home: &Path) -> PathBuf {
    non_empty(claude_config_dir)
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".claude"))
}

fn claude_credentials_file(config_dir: &Path) -> Result<Value, Failure> {
    let path = config_dir.join(".credentials.json");
    let shown = match path.strip_prefix(home()) {
        Ok(rest) => Path::new("~").join(rest),
        Err(_) => path.clone(),
    };
    let text = read_credential(&path, &format!("no Claude Code login ({})", shown.display()))?;
    Ok(serde_json::from_str(&text).map_err(|e| e.to_string())?)
}

/// First 8 hex digits of the sha256 of a config directory path.
fn dir_hash(dir: &str) -> String {
    Sha256::digest(dir.as_bytes()).iter().take(4).map(|b| format!("{b:02x}")).collect()
}

/// The keychain service Claude Code stores a login under: a custom
/// `CLAUDE_CONFIG_DIR` gets its own, suffixed with the first 8 hex digits of
/// the sha256 of the directory path.
fn claude_keychain_service(claude_config_dir: Option<&str>) -> String {
    match non_empty(claude_config_dir) {
        Some(dir) => {
            format!("Claude Code-credentials-{}", dir_hash(dir))
        }
        None => "Claude Code-credentials".into(),
    }
}

fn claude_keychain_credentials(service: &str) -> Result<Value, Failure> {
    let out = Command::new("security")
        .args(["find-generic-password", "-s", service, "-w"])
        .output()
        .map_err(|e| format!("could not run `security`: {e}"))?;
    if !out.status.success() {
        return Err(keychain_failure(out.status.code()));
    }
    Ok(serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?)
}

fn claude_credentials_with(
    is_macos: bool,
    claude_config_dir: Option<&str>,
    home: &Path,
    keychain: impl FnOnce(&str) -> Result<Value, Failure>,
) -> Result<(Value, &'static str), Failure> {
    let dir = claude_config_dir_from(claude_config_dir, home);
    if !is_macos || (non_empty(claude_config_dir).is_some() && dir.join(".credentials.json").is_file()) {
        claude_credentials_file(&dir).map(|v| (v, "credentials file"))
    } else {
        keychain(&claude_keychain_service(claude_config_dir)).map(|v| (v, "keychain entry"))
    }
}

fn claude_oauth_from_creds(
    creds: &Value,
    now_ms: i64,
    source: &str,
) -> Result<(String, Option<String>), Failure> {
    let oauth = &creds["claudeAiOauth"];
    let token = oauth["accessToken"]
        .as_str()
        .filter(|t| !t.trim().is_empty())
        .ok_or_else(|| Failure::signed_out(format!("{source} has no access token")))?;
    if let Some(exp) = oauth["expiresAt"].as_i64() {
        if exp <= now_ms {
            return Err("access token expired; run `claude` once to refresh it".into());
        }
    }
    let plan = oauth["subscriptionType"].as_str().map(str::to_string);
    Ok((token.to_string(), plan))
}

/// Claude Code's account record: `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`.
fn claude_account_file(claude_config_dir: Option<&str>, home: &Path) -> PathBuf {
    match non_empty(claude_config_dir) {
        Some(dir) => PathBuf::from(dir).join(".claude.json"),
        None => home.join(".claude.json"),
    }
}

/// The account fingerprint from `.claude.json`: the account within its organization.
fn claude_account_from(config: &Value) -> Option<String> {
    let account = &config["oauthAccount"];
    let id = non_empty(account["accountUuid"].as_str())?;
    let org = account["organizationUuid"].as_str().unwrap_or("");
    Some(fingerprint("claude", &format!("{id}:{org}")))
}

fn claude_account(claude_config_dir: Option<&str>) -> Option<String> {
    let text = std::fs::read_to_string(claude_account_file(claude_config_dir, &home())).ok()?;
    claude_account_from(&serde_json::from_str(&text).ok()?)
}

/// The default login first (`CLAUDE_CONFIG_DIR`, else `~/.claude`), then every
/// other home named in `claude-accounts.json`.
fn claude() -> Vec<Report> {
    let home = home();
    let env_dir = std::env::var("CLAUDE_CONFIG_DIR").ok();
    let default = claude_config_dir_from(env_dir.as_deref(), &home);
    let (configured, error) = match load_accounts(&crate::hosts::config_dir(), "claude-accounts.json") {
        Ok(c) => (c, None),
        Err(e) => (vec![], Some(e)),
    };
    let usual = home.join(".claude");
    let mut reports: Vec<_> = account_homes(default, configured, &home)
        .into_iter()
        .enumerate()
        .map(|(i, h)| {
            // The default keeps its environment value; another home is a
            // custom config dir, except `~/.claude`, which has no suffix.
            let dir = if i == 0 {
                env_dir.clone()
            } else if h.dir == usual {
                None
            } else {
                Some(h.dir.to_string_lossy().into_owned())
            };
            let mut r = claude_report(dir.as_deref()).unwrap_or_else(|f| failed("Claude", f));
            r.account_label = h.label;
            r
        })
        .collect();
    if let Some(error) = error {
        let mut r = failed("Claude", error.into());
        r.account_label = Some("claude-accounts.json".into());
        reports.push(r);
    }
    reports
}

fn claude_report(config_dir: Option<&str>) -> Result<Report, Failure> {
    let (creds, source) = claude_credentials_with(
        cfg!(target_os = "macos"),
        config_dir,
        &home(),
        claude_keychain_credentials,
    )?;
    let (token, plan) = claude_oauth_from_creds(&creds, Utc::now().timestamp_millis(), source)?;

    let (usage, stale_note) = claude_usage(&token, config_dir)?;

    let mut report = Report {
        provider: "Claude".into(),
        plan,
        account: claude_account(config_dir),
        ..Default::default()
    };
    report.stale = stale_note.is_some();
    report.notes.extend(stale_note);

    // `limits` lists every active window, including model-scoped weekly ones.
    let mut weekly_all: Option<f64> = None;
    let mut scoped: Vec<(String, f64)> = Vec::new();
    if let Some(limits) = usage["limits"].as_array() {
        for l in limits {
            let Some(pct) = l["percent"].as_f64() else { continue };
            let resets = parse_time(&l["resets_at"]);
            let w = match l["kind"].as_str().unwrap_or("") {
                "session" => Window::new("Session (5h)", pct, resets, Some(5 * HOUR)),
                "weekly_all" => {
                    weekly_all = Some(pct);
                    Window::new("Weekly", pct, resets, Some(WEEK))
                }
                kind => match l["scope"]["model"]["display_name"].as_str() {
                    Some(model) => {
                        scoped.push((model.to_string(), pct));
                        Window::new(format!("Weekly · {model}"), pct, resets, Some(WEEK)).pool(model)
                    }
                    None => Window::new(kind, pct, resets, None),
                },
            };
            report.windows.push(w);
        }
    } else {
        for (key, label, secs) in [("five_hour", "Session (5h)", 5 * HOUR), ("seven_day", "Weekly", WEEK)] {
            if let Some(pct) = usage[key]["utilization"].as_f64() {
                report.windows.push(Window::new(label, pct, parse_time(&usage[key]["resets_at"]), Some(secs)));
            }
        }
    }

    let extra = &usage["extra_usage"];
    if extra["is_enabled"].as_bool() == Some(true) {
        if let (Some(used), Some(limit)) = (extra["used_credits"].as_f64(), extra["monthly_limit"].as_f64()) {
            report.notes.push(format!("Extra usage: {used:.2} of {limit:.2} this month"));
        }
    }
    // The overage-included bucket is the first model-scoped one (T3 relies on the same).
    let scoped_model = scoped.first().map(|(m, _)| m.as_str());
    if let Some((count, details, expires)) = claude_reset_credits(&usage["cedar_ember"], scoped_model) {
        report.notes.push(reset_credit_note(count, &details, expires));
    }

    if let Some(all_used) = weekly_all {
        report.advice = model_advice(all_used, &scoped);
    }
    Ok(report)
}

/// Model usage also counts toward the overall weekly limit, so whichever has
/// less left is the one that stops that model. Advise only on a clear gap.
fn model_advice(weekly_used: f64, scoped: &[(String, f64)]) -> Vec<String> {
    let all_left = 100.0 - weekly_used;
    scoped
        .iter()
        .filter_map(|(model, used)| {
            let model_left = 100.0 - used;
            if model_left - all_left >= MODEL_ADVICE_GAP {
                Some(format!(
                    "The weekly limit runs out before {model}'s ({all_left:.0}% vs {model_left:.0}% left): \
                     use {model} freely for the rest of the week."
                ))
            } else if all_left - model_left >= MODEL_ADVICE_GAP {
                Some(format!(
                    "{model} runs out before the weekly limit ({model_left:.0}% vs {all_left:.0}% left): \
                     save {model} for harder tasks and use other models."
                ))
            } else {
                None
            }
        })
        .collect()
}

/// Reuse a Claude usage reading this young instead of asking again.
const CLAUDE_FRESH_SECS: i64 = 120;

/// The usage response, through a small cache. Anthropic rate-limits this
/// endpoint tightly (Claude Code and T3 poll it too), so a reading under two
/// minutes old is reused, and while rate-limited the last reading is shown
/// with a note giving its age. Returns the response and that note, if any.
fn claude_usage(token: &str, config_dir: Option<&str>) -> Res<(Value, Option<String>)> {
    // One cache file per config dir, so two logins do not overwrite each other.
    let cache_name = match non_empty(config_dir) {
        Some(dir) => {
            format!("claude-usage-{}.json", dir_hash(dir))
        }
        None => "claude-usage.json".into(),
    };
    let cache_file = cache_dir().join(cache_name);
    let mut hasher = DefaultHasher::new();
    token.hash(&mut hasher);
    let key = format!("{:016x}", hasher.finish());
    let now = Utc::now().timestamp();

    let cache = std::fs::read_to_string(&cache_file)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(|c| c["key"].as_str() == Some(&key));
    let fetched_at = cache.as_ref().and_then(|c| c["fetched_at"].as_i64());
    let retry_at = cache.as_ref().and_then(|c| c["retry_at"].as_i64()).unwrap_or(0);
    let cached_usage = cache.as_ref().map(|c| c["usage"].clone()).filter(|u| u.is_object());

    if let (Some(usage), Some(at)) = (&cached_usage, fetched_at) {
        if now - at < CLAUDE_FRESH_SECS {
            return Ok((usage.clone(), None));
        }
    }
    let rate_limited = |retry_at: i64| -> Res<(Value, Option<String>)> {
        let retry = Utc.timestamp_opt(retry_at, 0).single().map(until).unwrap_or_default();
        match (&cached_usage, fetched_at.and_then(|at| Utc.timestamp_opt(at, 0).single())) {
            (Some(usage), Some(at)) => Ok((
                usage.clone(),
                Some(format!(
                    "Anthropic is rate limiting usage checks: showing data from {} ago, retrying in {retry}",
                    ago(at)
                )),
            )),
            _ => Err(format!("Anthropic is rate limiting usage checks; retry in {retry}")),
        }
    };
    if retry_at > now {
        return rate_limited(retry_at);
    }

    // `cedar_ember=1` adds the limit-reset credits. The server reports them
    // only to a Claude Code user agent; other clients are told "ineligible".
    let mut req = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(15)))
        .http_status_as_error(false)
        .build()
        .new_agent()
        .get("https://api.anthropic.com/api/oauth/usage?cedar_ember=1")
        .header("Authorization", &format!("Bearer {token}"))
        .header("anthropic-beta", "oauth-2025-04-20");
    if let Some(v) = claude_cli_version() {
        req = req.header("User-Agent", &format!("claude-cli/{v} (external, cli)"));
    }
    let mut resp = req.call().map_err(|e| e.to_string())?;
    match resp.status().as_u16() {
        200..=299 => {
            let usage: Value = resp.body_mut().read_json().map_err(|e| format!("bad JSON: {e}"))?;
            write_private(&cache_file, &json!({ "key": key, "fetched_at": now, "usage": usage }).to_string());
            Ok((usage, None))
        }
        429 => {
            let wait = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.trim().parse::<i64>().ok())
                .unwrap_or(300);
            let retry_at = now + wait;
            let mut updated = cache.unwrap_or_else(|| json!({ "key": key }));
            updated["retry_at"] = json!(retry_at);
            write_private(&cache_file, &updated.to_string());
            rate_limited(retry_at)
        }
        code => Err(format!("HTTP {code}")),
    }
}

fn claude_cli_version() -> Option<String> {
    static VERSION: OnceLock<Option<String>> = OnceLock::new();
    VERSION
        .get_or_init(|| {
            let out = Command::new("claude")
                .arg("--version")
                .output()
                .or_else(|_| Command::new(home().join(".local/bin/claude")).arg("--version").output())
                .ok()?;
            let text = String::from_utf8_lossy(&out.stdout);
            let version = text.split_whitespace().next()?;
            version.starts_with(|c: char| c.is_ascii_digit()).then(|| version.to_string())
        })
        .clone()
}

/// Live reset credits, using T3's rules: a grant counts when it is not
/// paused, is usable now and has not ended, and only once the server names a
/// next grant. Details describe that next grant: what it resets, when it expires.
fn claude_reset_credits(
    block: &Value,
    scoped_model: Option<&str>,
) -> Option<(i64, Vec<String>, Option<DateTime<Utc>>)> {
    if block["eligible"].as_bool() != Some(true) {
        return None;
    }
    let now = Utc::now();
    let live: Vec<&Value> = block["grants"]
        .as_array()?
        .iter()
        .filter(|g| {
            g["paused"].as_bool() != Some(true)
                && g["usable_now"].as_bool() == Some(true)
                && (g["ends_at"].is_null() || parse_time(&g["ends_at"]).is_some_and(|t| t > now))
        })
        .collect();
    let next_id = block["next_grant_id"].as_str()?;
    let next = live.iter().find(|g| g["id"].as_str() == Some(next_id))?;
    let count = live.iter().filter_map(|g| g["resets_left"].as_i64()).sum::<i64>();
    if count <= 0 {
        return None;
    }

    let clears: Vec<String> = next["clears"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|c| match c {
            "five_hour" => "session".to_string(),
            "seven_day" => "weekly".to_string(),
            "seven_day_overage_included" => format!("{} weekly", scoped_model.unwrap_or("model")),
            other => other.replace('_', " "),
        })
        .collect();
    let kind = next["type"].as_str().unwrap_or("limit");
    let details = vec![if clears.is_empty() {
        format!("{kind} reset")
    } else {
        format!("{kind} reset: {}", clears.join(", "))
    }];
    Some((count, details, parse_time(&next["ends_at"])))
}

// ---------- Codex (codexUsageLimits.ts) ----------

fn codex_home_from(codex_home: Option<&str>, home: &Path) -> PathBuf {
    non_empty(codex_home)
        .map(PathBuf::from)
        .filter(|dir| dir.join("auth.json").is_file())
        .unwrap_or_else(|| home.join(".codex"))
}

#[derive(Deserialize)]
struct AccountsFile {
    accounts: Vec<AccountHome>,
}

#[derive(Deserialize)]
struct AccountHome {
    label: Option<String>,
    #[serde(rename = "home")]
    dir: PathBuf,
}

fn load_accounts(config_dir: &Path, file: &str) -> Res<Vec<AccountHome>> {
    match std::fs::read_to_string(config_dir.join(file)) {
        Ok(text) => serde_json::from_str::<AccountsFile>(&text)
            .map(|c| c.accounts)
            .map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(e.to_string()),
    }
}

fn load_codex_accounts(config_dir: &Path) -> Res<Vec<AccountHome>> {
    load_accounts(config_dir, "codex-accounts.json")
}

// Default first; a repeated home only supplies its first label.
fn account_homes(default: PathBuf, configured: Vec<AccountHome>, home: &Path) -> Vec<AccountHome> {
    let canonical = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.components().collect());
    let mut homes = vec![AccountHome { label: None, dir: default }];
    for mut c in configured {
        if let Ok(rest) = c.dir.strip_prefix("~") {
            c.dir = home.join(rest);
        }
        match homes.iter_mut().find(|h| canonical(&h.dir) == canonical(&c.dir)) {
            Some(h) if h.label.is_none() => h.label = c.label,
            Some(_) => {}
            None => homes.push(c),
        }
    }
    homes
}

fn codex() -> Vec<Report> {
    let home = home();
    let default = codex_home_from(std::env::var("CODEX_HOME").ok().as_deref(), &home);
    let configured = load_codex_accounts(&crate::hosts::config_dir());
    let (configured, error) = match configured {
        Ok(c) => (c, None),
        Err(e) => (vec![], Some(e)),
    };
    let mut reports: Vec<_> = account_homes(default, configured, &home)
        .into_iter()
        .map(|h| {
            let mut r = codex_usage(&h.dir).unwrap_or_else(|f| failed("Codex", f));
            r.account_label = h.label;
            r
        })
        .collect();
    if let Some(error) = error {
        let mut r = failed("Codex", error.into());
        r.account_label = Some("codex-accounts.json".into());
        reports.push(r);
    }
    reports
}

struct CodexAuth {
    token: String,
    account_id: Option<String>,
    /// Fingerprint of the ChatGPT user within the workspace.
    account: Option<String>,
}

fn codex_auth_from_dir(codex_home: &Path) -> Result<CodexAuth, Failure> {
    let auth_path = codex_home.join("auth.json");
    let shown = match auth_path.strip_prefix(home()) {
        Ok(rest) => Path::new("~").join(rest),
        Err(_) => auth_path.clone(),
    };
    let text = read_credential(&auth_path, &format!("no Codex login ({})", shown.display()))?;
    let auth: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let tokens = &auth["tokens"];
    let token = tokens["access_token"]
        .as_str()
        .filter(|t| !t.trim().is_empty())
        .ok_or_else(|| Failure::signed_out("Codex is not signed in with ChatGPT"))?;
    let account_id = tokens["account_id"].as_str().map(str::to_string);
    let account = tokens["id_token"]
        .as_str()
        .and_then(codex_user_from_id_token)
        .map(|user| fingerprint("codex", &format!("{user}:{}", account_id.as_deref().unwrap_or(""))));
    Ok(CodexAuth { token: token.to_string(), account_id, account })
}

/// The ChatGPT user in an ID token: the OpenAI auth claim's `chatgpt_user_id`,
/// else its `user_id`, else the token subject. The signature is not checked:
/// the token only names the account, it grants nothing here.
fn codex_user_from_id_token(jwt: &str) -> Option<String> {
    let payload = base64url_decode(jwt.split('.').nth(1)?)?;
    let claims: Value = serde_json::from_slice(&payload).ok()?;
    let auth = &claims["https://api.openai.com/auth"];
    [&auth["chatgpt_user_id"], &auth["user_id"], &claims["sub"]]
        .into_iter()
        .find_map(|v| non_empty(v.as_str()))
        .map(str::to_string)
}

/// Unpadded base64url, as used in JWTs.
fn base64url_decode(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in text.trim_end_matches('=').bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

fn codex_usage(dir: &Path) -> Result<Report, Failure> {
    let CodexAuth { token, account_id, account } = codex_auth_from_dir(dir)?;

    let mut headers = vec![
        ("Authorization", format!("Bearer {token}")),
        ("User-Agent", "codex-cli".to_string()),
    ];
    if let Some(account) = account_id {
        headers.push(("ChatGPT-Account-Id", account));
    }
    let headers: Vec<(&str, &str)> = headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
    // The usage endpoint reports only credit counts; the expiries come from
    // the endpoint the Codex app-server reads (backend-client rate_limit_resets.rs).
    let (usage, reset_credits) = both(
        || get_json("https://chatgpt.com/backend-api/wham/usage", &headers),
        || get_json("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits", &headers),
    );
    let usage = usage.map_err(|e| {
        if e == "HTTP 401" { "token expired; run `codex` once to refresh it".into() } else { e }
    })?;

    let plan = usage["plan_type"].as_str().map(str::to_string);
    let mut report = Report { provider: "Codex".into(), plan: plan.clone(), account, ..Default::default() };

    // Primary with no duration is 5h on paid plans and 30 days on Free/Go.
    let primary_fallback = if matches!(plan.as_deref(), Some("free" | "go")) { 30 * 24 * HOUR } else { 5 * HOUR };
    for (key, fallback) in [("primary_window", primary_fallback), ("secondary_window", WEEK)] {
        let w = &usage["rate_limit"][key];
        let Some(pct) = w["used_percent"].as_f64() else { continue };
        let secs = w["limit_window_seconds"].as_i64().filter(|&s| s > 0).unwrap_or(fallback);
        report.windows.push(Window::new(duration_label(secs), pct, parse_time(&w["reset_at"]), Some(secs)));
    }

    let credits = &usage["credits"];
    if credits["unlimited"].as_bool() == Some(true) {
        report.notes.push("Credits: unlimited".into());
    } else if let Some(balance) = credits["balance"].as_str().and_then(|b| b.parse::<f64>().ok()) {
        report.notes.push(format!("Credits: {balance:.2}"));
    }
    let resets = &usage["rate_limit_reset_credits"];
    if let Some(n) = resets["available_count"].as_i64().filter(|&n| n > 0) {
        let usable = resets["applicable_available_count"].as_i64().filter(|&a| a < n);
        let mut details: Vec<String> = usable.map(|a| format!("{a} usable now")).into_iter().collect();
        // As T3 does: the next to expire among the credits still available.
        let available: Vec<&Value> = reset_credits
            .as_ref()
            .ok()
            .and_then(|v| v["credits"].as_array())
            .into_iter()
            .flatten()
            .filter(|c| c["status"].as_str() == Some("available"))
            .collect();
        let expires = available.iter().filter_map(|c| parse_time(&c["expires_at"])).min();
        if let Some(title) = available.iter().find_map(|c| c["title"].as_str()) {
            details.insert(0, title.to_string());
        }
        report.notes.push(reset_credit_note(n, &details, expires));
    }
    Ok(report)
}

// ---------- Antigravity (antigravityUsageLimits.ts, AntigravityInstallation.ts) ----------

/// First Antigravity CLI release with `usage --json`.
const ANTIGRAVITY_USAGE_MIN_VERSION: (u64, u64, u64) = (1, 5, 22);
const ANTIGRAVITY_USAGE_TIMEOUT: Duration = Duration::from_secs(20);
const ANTIGRAVITY_KEYCHAIN_TIMEOUT: Duration = Duration::from_secs(5);
const ANTIGRAVITY_MAX_STDOUT_BYTES: u64 = 256 * 1024;
const ANTIGRAVITY_MAX_STDERR_BYTES: u64 = 16 * 1024;

const ANTIGRAVITY_REMOVED_ENV_KEYS: &[&str] = &[
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_CLOUD_QUOTA_PROJECT",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GCLOUD_PROJECT",
    "CLOUDSDK_CORE_PROJECT",
    "AGY_ACP_CCPA_PROJECT",
    "AGY_ACP_ENABLE_OAUTH",
    "GEMINI_HOME",
    "AGY_ACP_FORCE_FILE_STORAGE",
    "AGY_CLI_DISABLE_AUTO_UPDATE",
    "BROWSER",
    "PYTHONUNBUFFERED",
    "ELECTRON_RUN_AS_NODE",
    "CHROME_CRASHPAD_PIPE_NAME",
];

#[derive(Debug, PartialEq, Eq)]
struct AntigravityExecutable {
    path: PathBuf,
    version: Option<String>,
}

enum AntigravityAuth {
    FileToken(PathBuf),
    MacOsKeychain(PathBuf),
}

struct TempUsageHome(PathBuf);

impl TempUsageHome {
    fn new() -> Res<Self> {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "ai-usage-agy-{}-{}-{seq}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|e| format!("could not create {}: {e}", dir.display()))?;
        Ok(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempUsageHome {
    fn drop(&mut self) {
        // Remove the Keychains symlink explicitly before removing the tree.
        let keychains = self.0.join("Library/Keychains");
        if keychains.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink()) {
            let _ = std::fs::remove_file(&keychains);
        }
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn is_executable_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && (m.permissions().mode() & 0o111) != 0)
}

fn absolutize(path: PathBuf) -> PathBuf {
    if path.is_absolute() {
        path
    } else {
        std::env::current_dir().map(|cwd| cwd.join(&path)).unwrap_or(path)
    }
}

fn find_on_path(command: &str, path_env: Option<&str>) -> Option<PathBuf> {
    if command.contains('/') {
        let p = PathBuf::from(command);
        return is_executable_file(&p).then(|| absolutize(p));
    }
    for dir in std::env::split_paths(path_env?) {
        let candidate = dir.join(command);
        if is_executable_file(&candidate) {
            return Some(absolutize(candidate));
        }
    }
    None
}

fn expand_home(raw: &str, home: &Path) -> PathBuf {
    if raw == "~" {
        home.to_path_buf()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        home.join(rest)
    } else {
        PathBuf::from(raw)
    }
}

fn antigravity_platform_target() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    format!("{os}-{arch}")
}

fn antigravity_settings_binary_path(userdata: &Path) -> Option<String> {
    let text = std::fs::read_to_string(userdata.join("settings.json")).ok()?;
    let settings: Value = serde_json::from_str(&text).ok()?;
    let instances = settings["providerInstances"].as_object()?;
    let mut keys: Vec<&String> = instances.keys().collect();
    keys.sort();
    for key in keys {
        let inst = &instances[key];
        if inst["driver"].as_str() == Some("antigravity")
            && let Some(bin) = non_empty(inst["config"]["binaryPath"].as_str())
        {
            return Some(bin.to_string());
        }
    }
    None
}

fn find_managed_antigravity_executable(t3_base: &Path, target: &str) -> Option<AntigravityExecutable> {
    let managed = t3_base.join("tools/antigravity-acp").join(target);
    let active: Value = serde_json::from_str(&std::fs::read_to_string(managed.join("active.json")).ok()?).ok()?;
    let release_id = non_empty(active["releaseId"].as_str())?;
    if release_id.len() != 64 || !release_id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    let version_dir = managed.join("versions").join(release_id);
    let record: Value =
        serde_json::from_str(&std::fs::read_to_string(version_dir.join(".install-complete.json")).ok()?).ok()?;
    let name = non_empty(record["executable"]["name"].as_str()).unwrap_or("antigravity");
    if name.contains('/') || name.contains('\\') || name == "." || name == ".." {
        return None;
    }
    let path = version_dir.join(name);
    if !is_executable_file(&path) {
        return None;
    }
    let version = non_empty(record["version"].as_str()).map(str::to_string);
    Some(AntigravityExecutable { path, version })
}

fn find_antigravity_executable_in(
    t3_base: Option<&Path>,
    userdata: Option<&Path>,
    home: &Path,
    path_env: Option<&str>,
    target: &str,
) -> Option<AntigravityExecutable> {
    if let Some(override_bin) = userdata.and_then(antigravity_settings_binary_path) {
        let expanded = expand_home(&override_bin, home);
        if let Some(path) = find_on_path(&expanded.to_string_lossy(), path_env) {
            return Some(AntigravityExecutable { path, version: None });
        }
    }
    if let Some(exe) = t3_base.and_then(|base| find_managed_antigravity_executable(base, target)) {
        return Some(exe);
    }
    find_on_path("agy", path_env).map(|path| AntigravityExecutable { path, version: None })
}

fn antigravity_version_supported(version: &str) -> bool {
    let mut parts = version.trim().trim_start_matches('v').split('.');
    let parse = |s: Option<&str>| -> Option<u64> {
        let s = s?;
        let digits: String = s.chars().take_while(|c| c.is_ascii_digit()).collect();
        (!digits.is_empty()).then(|| digits.parse().ok()).flatten()
    };
    let (Some(maj), Some(min), Some(pat)) = (parse(parts.next()), parse(parts.next()), parse(parts.next())) else {
        return true;
    };
    (maj, min, pat) >= ANTIGRAVITY_USAGE_MIN_VERSION
}

/// `None` when T3 has no Antigravity provider directory or no `antigravity-oauth-token` in it.
fn find_antigravity_token_in(userdata: &Path) -> Res<Option<PathBuf>> {
    let root = userdata.join("providers/antigravity");
    let entries = match std::fs::read_dir(&root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("could not read {}: {e}", root.display())),
    };
    let mut paths: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path().join("antigravity-acp/antigravity-oauth-token"))
        .filter(|p| p.is_file())
        .collect();
    paths.sort();
    Ok(paths.into_iter().next())
}

fn find_antigravity_file_token(userdata: Option<&Path>, home: &Path, is_macos: bool) -> Res<Option<PathBuf>> {
    if let Some(ud) = userdata
        && let Some(path) = find_antigravity_token_in(ud)?
    {
        return Ok(Some(path));
    }
    if is_macos {
        // On macOS, agy 1.5.x uses the login Keychain; avoid letting a stale standalone file shadow it.
        return Ok(None);
    }
    let standalone = home.join(".gemini/antigravity-cli/antigravity-oauth-token");
    Ok(standalone.is_file().then_some(standalone))
}

/// Checks macOS Keychain metadata for agy 1.5.x's Google sign-in without reading the secret (`-w`).
/// Mirrors T3's `hasMacOsKeychainCredential`: times out after 5s and treats any failure as absent.
fn antigravity_macos_keychain_has_credential(user_home: &Path, path_env: Option<&str>) -> bool {
    if !user_home.join("Library/Keychains").exists() {
        return false;
    }
    let mut child = match Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", "gemini", "-a", "antigravity"])
        .env_clear()
        .env("HOME", user_home)
        .env("PATH", non_empty(path_env).unwrap_or("/usr/bin:/bin"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => return false,
    };
    let deadline = Instant::now() + ANTIGRAVITY_KEYCHAIN_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.code() == Some(0),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

fn resolve_antigravity_ca_bundle() -> Option<PathBuf> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let nix = std::env::var("NIX_SSL_CERT_FILE").ok();
    [
        nix.as_deref(),
        Some("/etc/ssl/certs/ca-bundle.crt"),
        Some("/etc/ssl/certs/ca-certificates.crt"),
        Some("/etc/pki/tls/certs/ca-bundle.crt"),
        Some("/etc/ssl/cert.pem"),
    ]
    .into_iter()
    .flatten()
    .map(Path::new)
    .find(|p| p.is_absolute() && p.is_file())
    .map(Path::to_path_buf)
}

fn antigravity_account_from_email(email: &str) -> Option<String> {
    non_empty(Some(email)).map(|e| fingerprint("antigravity", &e.to_ascii_lowercase()))
}

fn antigravity_email_from_token_file(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    non_empty(v["id_token_email"].as_str()).map(str::to_string)
}

fn antigravity_email_from_cli_log(log_text: &str) -> Option<String> {
    const MARKER: &str = "applyAuthResult: email=";
    let (_, rest) = log_text.rsplit_once(MARKER)?;
    let email = rest.split(|c: char| c == ',' || c.is_whitespace()).next()?;
    non_empty(Some(email)).map(str::to_string)
}

fn antigravity() -> Result<Report, Failure> {
    let user_home = home();
    let userdata = t3_userdata();
    let t3_base = t3_base_dir();
    let path_env = std::env::var("PATH").ok();

    let auth = match find_antigravity_file_token(userdata.as_deref(), &user_home, cfg!(target_os = "macos"))? {
        Some(path) => AntigravityAuth::FileToken(path),
        None if cfg!(target_os = "macos")
            && antigravity_macos_keychain_has_credential(&user_home, path_env.as_deref()) =>
        {
            AntigravityAuth::MacOsKeychain(user_home.join("Library/Keychains"))
        }
        None => return Err(Failure::signed_out("no Antigravity sign-in found")),
    };

    let exe = find_antigravity_executable_in(
        t3_base.as_deref(),
        userdata.as_deref(),
        &user_home,
        path_env.as_deref(),
        &antigravity_platform_target(),
    )
    .ok_or("Antigravity CLI not found (install it in T3 Code or put `agy` on PATH)")?;

    antigravity_probe(&exe, &auth)
}

fn antigravity_probe(exe: &AntigravityExecutable, auth: &AntigravityAuth) -> Result<Report, Failure> {
    antigravity_probe_with_timeout(exe, auth, ANTIGRAVITY_USAGE_TIMEOUT)
}

fn antigravity_probe_with_timeout(
    exe: &AntigravityExecutable,
    auth: &AntigravityAuth,
    timeout: Duration,
) -> Result<Report, Failure> {
    if let Some(version) = &exe.version
        && !antigravity_version_supported(version)
    {
        return Err(format!("Antigravity {version} is too old; update to 1.5.22 or newer to see limits").into());
    }

    let usage_home = TempUsageHome::new()?;
    let mut email = match auth {
        AntigravityAuth::FileToken(token_path) => {
            let dest = usage_home.path().join(".gemini/antigravity-cli/antigravity-oauth-token");
            let parent = dest.parent().unwrap();
            std::fs::create_dir_all(parent).map_err(|e| format!("could not create {}: {e}", parent.display()))?;
            std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("could not protect {}: {e}", parent.display()))?;
            std::fs::copy(token_path, &dest).map_err(|e| format!("could not copy Antigravity token: {e}"))?;
            std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o600))
                .map_err(|e| format!("could not protect copied Antigravity token: {e}"))?;
            antigravity_email_from_token_file(token_path)
        }
        AntigravityAuth::MacOsKeychain(user_keychains) => {
            let lib = usage_home.path().join("Library");
            std::fs::create_dir_all(&lib).map_err(|e| format!("could not create {}: {e}", lib.display()))?;
            std::fs::set_permissions(&lib, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("could not protect {}: {e}", lib.display()))?;
            std::os::unix::fs::symlink(user_keychains, lib.join("Keychains"))
                .map_err(|e| format!("could not link Keychains: {e}"))?;
            None
        }
    };

    let (code, stdout, stderr) = run_antigravity_usage(&exe.path, usage_home.path(), timeout)?;
    if email.is_none()
        && let Ok(log) = std::fs::read_to_string(usage_home.path().join(".gemini/antigravity-cli/cli.log"))
    {
        email = antigravity_email_from_cli_log(&log);
    }

    if code != Some(0) {
        if stderr.to_ascii_lowercase().contains("please sign in") {
            return Err(Failure::signed_out("Antigravity is not signed in"));
        }
        if stderr.contains("unexpected argument \"usage\"") {
            return Err("Antigravity CLI is too old; update to 1.5.22 or newer to see limits".into());
        }
        let detail = stderr
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| match code {
                Some(c) => format!("`agy usage` exited with status {c}"),
                None => "`agy usage` was killed".into(),
            });
        return Err(detail.into());
    }

    let payload: Value =
        serde_json::from_str(stdout.trim()).map_err(|e| format!("bad JSON from `agy usage`: {e}"))?;
    let windows = antigravity_usage_windows(&payload)?;
    let account = email.as_deref().and_then(antigravity_account_from_email);
    Ok(Report { provider: "Antigravity".into(), windows, account, ..Default::default() })
}

fn kill_process_group(pid: u32) {
    let _ = Command::new("/bin/kill")
        .args(["-9", &format!("-{pid}")])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn run_antigravity_usage(executable: &Path, usage_home: &Path, timeout: Duration) -> Res<(Option<i32>, String, String)> {
    let executable = absolutize(executable.to_path_buf());
    let mut cmd = Command::new(&executable);
    cmd.args(["usage", "--json"])
        .current_dir(usage_home)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);

    let mut has_ssl_cert = false;
    let mut ssh_conn: Option<String> = None;
    for (k, v) in std::env::vars_os() {
        let upper = k.to_string_lossy().to_ascii_uppercase();
        if ANTIGRAVITY_REMOVED_ENV_KEYS.contains(&upper.as_str()) {
            continue;
        }
        if upper == "SSL_CERT_FILE" || upper == "SSL_CERT_DIR" {
            has_ssl_cert = true;
        }
        if upper == "SSH_CONNECTION" {
            let s = v.to_string_lossy();
            if !s.trim().is_empty() {
                ssh_conn = Some(s.into_owned());
            }
            continue;
        }
        cmd.env(k, v);
    }
    if !has_ssl_cert
        && let Some(ca) = resolve_antigravity_ca_bundle()
    {
        cmd.env("SSL_CERT_FILE", ca);
    }
    cmd.env("HOME", usage_home)
        .env("USERPROFILE", usage_home)
        .env("SSH_CONNECTION", ssh_conn.as_deref().unwrap_or("127.0.0.1 0 127.0.0.1 0"))
        .env("AGY_ACP_FORCE_FILE_STORAGE", "1")
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");

    let mut child = cmd.spawn().map_err(|e| format!("could not run {}: {e}", executable.display()))?;
    let pid = child.id();
    let drain = |pipe: Option<Box<dyn Read + Send>>, cap: u64| {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut p) = pipe {
                let _ = (&mut p).take(cap).read_to_end(&mut buf);
                // Keep draining past the capture cap so the child never hits SIGPIPE/EPIPE.
                let _ = std::io::copy(&mut p, &mut std::io::sink());
            }
            let _ = tx.send(buf);
        });
        rx
    };
    let out_rx = drain(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>), ANTIGRAVITY_MAX_STDOUT_BYTES);
    let err_rx = drain(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>), ANTIGRAVITY_MAX_STDERR_BYTES);

    let deadline = Instant::now() + timeout;
    let code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                kill_process_group(pid);
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("`agy usage` timed out after {}s", timeout.as_secs()));
            }
            Err(e) => {
                kill_process_group(pid);
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("could not wait for `agy usage`: {e}"));
            }
        }
    };
    // Reap any stray helpers still holding stdout/stderr after the CLI exited.
    let grace = Duration::from_millis(250);
    let out = match out_rx.recv_timeout(grace) {
        Ok(b) => b,
        Err(_) => {
            kill_process_group(pid);
            out_rx.recv_timeout(grace).unwrap_or_default()
        }
    };
    let err = match err_rx.recv_timeout(grace) {
        Ok(b) => b,
        Err(_) => {
            kill_process_group(pid);
            err_rx.recv_timeout(grace).unwrap_or_default()
        }
    };
    Ok((code, String::from_utf8_lossy(&out).into_owned(), String::from_utf8_lossy(&err).into_owned()))
}

/// Parses `agy usage --json` output into `Window`s.
fn antigravity_usage_windows(payload: &Value) -> Res<Vec<Window>> {
    if payload["status"].as_str() != Some("SUCCESS") || payload["command"]["name"].as_str() != Some("usage") {
        return Err("Antigravity returned an unexpected usage payload".into());
    }
    let groups = payload["command"]["data"]["groups"]
        .as_array()
        .ok_or("Antigravity returned an unexpected usage payload")?;
    let mut windows = Vec::new();
    for group in groups {
        let group_name = non_empty(group["name"].as_str());
        for bucket in group["buckets"].as_array().into_iter().flatten() {
            let Some(id) = bucket["id"].as_str() else { continue };
            let Some(remaining) = bucket["remaining_fraction"].as_f64().filter(|f| f.is_finite()) else {
                continue;
            };
            let family = if id.starts_with("gemini-argon-") {
                "Argon"
            } else if id.starts_with("gemini-") {
                "Gemini"
            } else if id.starts_with("3p-") {
                "Claude & GPT"
            } else {
                group_name.unwrap_or(id)
            };
            let (span, secs) = match bucket["window"].as_str() {
                Some("weekly") => ("Weekly", Some(WEEK)),
                Some("5h") => ("Session (5h)", Some(5 * HOUR)),
                _ => (non_empty(bucket["name"].as_str()).unwrap_or("Quota"), None),
            };
            let used = (1.0 - remaining.clamp(0.0, 1.0)) * 100.0;
            // Untouched buckets report the Unix epoch or a synthetic now + window length.
            let resets_at = if used > 0.0 {
                parse_time(&bucket["reset_time"]).filter(|t| t.timestamp() > 0)
            } else {
                None
            };
            windows.push(Window::new(format!("{family} · {span}"), used, resets_at, secs).pool(family));
        }
    }
    if windows.is_empty() {
        return Err("Antigravity returned no quota information".into());
    }
    windows.sort_by(|a, b| a.label.cmp(&b.label));
    Ok(windows)
}

/// Best-effort write readable only by the user; a failed cache write is not an error.
fn write_private(path: &Path, contents: &str) {
    use std::io::Write;
    let Some(dir) = path.parent() else { return };
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path);
    if let Ok(mut f) = file {
        let _ = f.write_all(contents.as_bytes());
    }
}

// ---------- ChatLLM / Abacus (abacusUsageLimits.ts) ----------

fn abacus() -> Result<Report, Failure> {
    let key = env_or_t3_secret("ABACUS_API_KEY", "provider-env-YWJhY3Vz-QUJBQ1VTX0FQSV9LRVk.bin")?
        .ok_or_else(|| Failure::signed_out("no ABACUS_API_KEY (env or T3 Code secret)"))?;
    let bearer = format!("Bearer {key}");
    let headers = [("apiKey", key.as_str()), ("Authorization", bearer.as_str()), ("Accept", "application/json")];

    let (points, billing) = both(
        || get_json("https://apps.abacus.ai/api/_getOrganizationComputePoints", &headers),
        || {
            let mut req = agent().post("https://apps.abacus.ai/api/_getBillingInfo");
            for (k, v) in headers {
                req = req.header(k, v);
            }
            read_json(req.send_empty())
        },
    );
    let points = points?;
    if let Some(err) = points["error"].as_str() {
        return Err(err.into());
    }
    let billing = billing.unwrap_or(Value::Null);

    let r = &points["result"];
    let left = r["computePointsLeft"]
        .as_f64()
        .or_else(|| r["curr_month_avail_points"].as_f64())
        .ok_or("response has no remaining credit count")?;
    let total = r["totalComputePoints"].as_f64().filter(|&t| t > 0.0);
    let used = total.map_or(0.0, |t| (t - left) / t * 100.0);

    let resets_at = [&billing["result"]["nextBillingDate"], &r["nextBillingDate"], &r["resetAt"]]
        .into_iter()
        .find_map(parse_time);
    // Credits renew monthly on the billing date.
    let period = resets_at
        .and_then(|end| end.checked_sub_months(Months::new(1)).map(|start| (end - start).num_seconds()));

    let detail = match total {
        Some(t) => format!("{} / {} left", thousands(left), thousands(t)),
        None => format!("{} left", thousands(left)),
    };
    Ok(Report {
        provider: "ChatLLM".into(),
        plan: billing["result"]["currentTier"].as_str().map(str::to_string),
        account: Some(abacus_account_from(&billing, &key)),
        windows: vec![Window::new("Monthly credits", used, resets_at, period).detail(detail)],
        ..Default::default()
    })
}

/// Abacus shows an API key no account id, and each machine may hold its own
/// key, so the subscription's start time names the account; the key stands
/// in when billing could not be read.
fn abacus_account_from(billing: &Value, key: &str) -> String {
    match non_empty(billing["result"]["subscriptionStartTime"].as_str()) {
        Some(start) => fingerprint("chatllm", &format!("subscription:{start}")),
        None => fingerprint("chatllm", &format!("key:{key}")),
    }
}

fn thousands(n: f64) -> String {
    let digits = format!("{}", n.round() as i64);
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 && c != '-' {
            out.push(',');
        }
        out.push(c);
    }
    out
}

// ---------- Zed (zedAccountUsage.ts) ----------

fn zed() -> Result<Report, Failure> {
    let session = env_or_t3_secret("ZED_DASHBOARD_SESSION", "provider-config-emVk-emVk-ZGFzaGJvYXJkU2Vzc2lvbg.bin")?
        .ok_or_else(|| Failure::signed_out("no Zed dashboard session (env or T3 Code secret)"))?;
    let headers = [
        ("Accept", "application/json"),
        ("Cookie", session.as_str()),
        ("Origin", "https://dashboard.zed.dev"),
    ];
    let signed_out = |e: String| {
        if matches!(e.as_str(), "HTTP 401" | "HTTP 403" | "HTTP 302") {
            "dashboard session expired; replace it in T3's Zed settings".to_string()
        } else {
            e
        }
    };
    let (usage, sub) = both(
        || get_json("https://cloud.zed.dev/frontend/billing/usage", &headers),
        || get_json("https://cloud.zed.dev/frontend/billing/subscriptions/current", &headers),
    );
    let (usage, sub) = (usage.map_err(signed_out)?, sub.map_err(signed_out)?);

    let spend = &usage["current_usage"]["token_spend"];
    let spent = spend["spend_in_cents"].as_f64().ok_or("Zed reported no token spend")?;
    let limit = spend["limit_in_cents"].as_f64().filter(|&l| l > 0.0);

    // Zed keeps reporting the ended period for hours after the monthly rollover.
    let mut end = parse_time(&sub["subscription"]["period"]["end_at"]);
    while let Some(e) = end.filter(|e| *e <= Utc::now()) {
        end = e.checked_add_months(Months::new(1));
    }
    let period = end.and_then(|e| e.checked_sub_months(Months::new(1)).map(|s| (e - s).num_seconds()));

    let detail = match limit {
        Some(l) => format!("${:.2} of ${:.2}", spent / 100.0, l / 100.0),
        None => format!("${:.2}, no limit", spent / 100.0),
    };
    let used = limit.map_or(0.0, |l| spent / l * 100.0);
    Ok(Report {
        provider: "Zed".into(),
        plan: sub["subscription"]["name"].as_str().map(str::to_string),
        account: Some(zed_account_from(&sub, &session)),
        windows: vec![Window::new("Monthly token spend", used, end, period).detail(detail)],
        ..Default::default()
    })
}

/// The subscription id names the account; the session cookie stands in when it is missing.
fn zed_account_from(sub: &Value, session: &str) -> String {
    match &sub["subscription"]["id"] {
        Value::String(id) if !id.trim().is_empty() => fingerprint("zed", id.trim()),
        Value::Number(id) => fingerprint("zed", &id.to_string()),
        _ => fingerprint("zed", &format!("session:{session}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scoped(pct: f64) -> Vec<(String, f64)> {
        vec![("Fable".to_string(), pct)]
    }

    #[test]
    fn advises_using_model_when_weekly_runs_out_first() {
        let advice = model_advice(90.0, &scoped(60.0));
        assert_eq!(advice.len(), 1);
        assert!(advice[0].contains("use Fable freely"), "{advice:?}");
        assert!(advice[0].contains("10% vs 40% left"), "{advice:?}");
    }

    #[test]
    fn advises_saving_model_when_it_runs_out_first() {
        let advice = model_advice(30.0, &scoped(95.0));
        assert!(advice[0].contains("save Fable"), "{advice:?}");
    }

    #[test]
    fn no_advice_for_small_gaps() {
        assert!(model_advice(7.0, &scoped(3.0)).is_empty());
        assert!(model_advice(50.0, &scoped(65.0)).is_empty());
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "ai-usage-test-{name}-{}-{}",
                std::process::id(),
                Utc::now().timestamp_nanos_opt().unwrap_or_default()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn claude_linux_reads_default_and_custom_config_dir() {
        let tmp = TempDir::new("claude-linux");
        let default_dir = tmp.path().join(".claude");
        std::fs::create_dir_all(&default_dir).unwrap();
        write_private(
            &default_dir.join(".credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"linux-default-tok","expiresAt":4102444800000,"subscriptionType":"max"}}"#,
        );

        let (creds, source) = claude_credentials_with(false, None, tmp.path(), |_| {
            Err("keychain should not run on Linux".into())
        })
        .unwrap();
        assert_eq!(source, "credentials file");
        let (tok, plan) = claude_oauth_from_creds(&creds, 1_700_000_000_000, source).unwrap();
        assert_eq!(tok, "linux-default-tok");
        assert_eq!(plan.as_deref(), Some("max"));

        let custom_dir = tmp.path().join("custom-claude");
        std::fs::create_dir_all(&custom_dir).unwrap();
        write_private(
            &custom_dir.join(".credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"linux-custom-tok","subscriptionType":"pro"}}"#,
        );
        let (creds, source) = claude_credentials_with(
            false,
            Some(custom_dir.to_str().unwrap()),
            tmp.path(),
            |_| Err("keychain should not run on Linux".into()),
        )
        .unwrap();
        let (tok, plan) = claude_oauth_from_creds(&creds, 1_700_000_000_000, source).unwrap();
        assert_eq!(tok, "linux-custom-tok");
        assert_eq!(plan.as_deref(), Some("pro"));
    }

    #[test]
    fn claude_macos_uses_keychain_by_default_and_honors_config_dir_file() {
        let tmp = TempDir::new("claude-macos");
        let (creds, source) = claude_credentials_with(true, None, tmp.path(), |service| {
            assert_eq!(service, "Claude Code-credentials");
            Ok(json!({"claudeAiOauth":{"accessToken":"mac-kc-tok","subscriptionType":"max"}}))
        })
        .unwrap();
        assert_eq!(source, "keychain entry");
        let (tok, plan) = claude_oauth_from_creds(&creds, 1_700_000_000_000, source).unwrap();
        assert_eq!(tok, "mac-kc-tok");
        assert_eq!(plan.as_deref(), Some("max"));

        let custom_dir = tmp.path().join("custom-claude");
        std::fs::create_dir_all(&custom_dir).unwrap();
        write_private(
            &custom_dir.join(".credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"mac-file-tok","subscriptionType":"pro"}}"#,
        );
        let (creds, source) = claude_credentials_with(
            true,
            Some(custom_dir.to_str().unwrap()),
            tmp.path(),
            |_| Err("keychain should not be called when CLAUDE_CONFIG_DIR has credentials".into()),
        )
        .unwrap();
        assert_eq!(source, "credentials file");
        let (tok, _) = claude_oauth_from_creds(&creds, 1_700_000_000_000, source).unwrap();
        assert_eq!(tok, "mac-file-tok");
    }

    #[test]
    fn claude_custom_config_dir_has_its_own_keychain_service() {
        assert_eq!(claude_keychain_service(None), "Claude Code-credentials");
        assert_eq!(claude_keychain_service(Some(" ")), "Claude Code-credentials");
        // sha256("/Users/tvh0021/.claude_personal") starts with a5cb048f.
        assert_eq!(
            claude_keychain_service(Some("/Users/tvh0021/.claude_personal")),
            "Claude Code-credentials-a5cb048f"
        );
        let tmp = TempDir::new("claude-service");
        let (creds, _) = claude_credentials_with(true, Some("/custom"), tmp.path(), |service| {
            assert_eq!(service, claude_keychain_service(Some("/custom")));
            Ok(json!({"claudeAiOauth":{"accessToken":"custom-kc-tok"}}))
        })
        .unwrap();
        assert_eq!(creds["claudeAiOauth"]["accessToken"], "custom-kc-tok");
    }

    #[test]
    fn claude_credentials_error_cases() {
        let tmp = TempDir::new("claude-errors");
        let missing = claude_credentials_with(false, None, tmp.path(), |_| unreachable!()).unwrap_err();
        assert_eq!(
            missing.message,
            format!("no Claude Code login ({})", tmp.path().join(".claude/.credentials.json").display())
        );
        assert!(!missing.signed_in);

        let no_token = claude_oauth_from_creds(&json!({"claudeAiOauth":{}}), 1000, "keychain entry").unwrap_err();
        assert_eq!(no_token.message, "keychain entry has no access token");
        assert!(!no_token.signed_in);

        let expired = claude_oauth_from_creds(
            &json!({"claudeAiOauth":{"accessToken":"tok","expiresAt":1000}}),
            1000,
            "credentials file",
        )
        .unwrap_err();
        assert_eq!(expired.message, "access token expired; run `claude` once to refresh it");
        assert!(expired.signed_in, "an expired token is a real failure, not a missing sign-in");
    }

    #[test]
    fn codex_default_first_and_homes_read_once() {
        let tmp = TempDir::new("codex");
        let usual = tmp.path().join(".codex");
        let custom = tmp.path().join("custom-codex");
        std::fs::create_dir_all(&custom).unwrap();
        assert_eq!(codex_home_from(None, tmp.path()), usual);
        assert_eq!(codex_home_from(Some(custom.to_str().unwrap()), tmp.path()), usual);
        write_private(&custom.join("auth.json"), r#"{"tokens":{"access_token":"codex-tok","account_id":"acct-42"}}"#);
        assert_eq!(codex_home_from(Some(custom.to_str().unwrap()), tmp.path()), custom);
        let auth = codex_auth_from_dir(&custom).ok().unwrap();
        assert_eq!(auth.token, "codex-tok");
        assert_eq!(auth.account_id.as_deref(), Some("acct-42"));
        assert_eq!(auth.account, None);

        assert!(load_codex_accounts(tmp.path()).unwrap().is_empty());
        write_private(&tmp.path().join("codex-accounts.json"), r#"{"accounts":[
            {"label":"RIT","home":"~/custom-codex"},
            {"label":"Personal","home":"~/.codex"},
            {"label":"Again","home":"~/custom-codex/."}]}"#);
        let homes = account_homes(usual.clone(), load_codex_accounts(tmp.path()).unwrap(), tmp.path());
        assert_eq!(homes.len(), 2);
        assert_eq!((&homes[0].dir, homes[0].label.as_deref()), (&usual, Some("Personal")));
        assert_eq!((&homes[1].dir, homes[1].label.as_deref()), (&custom, Some("RIT")));
        let homes = account_homes(custom.clone(), load_codex_accounts(tmp.path()).unwrap(), tmp.path());
        assert_eq!(homes.len(), 2);
        assert_eq!((&homes[0].dir, homes[0].label.as_deref()), (&custom, Some("RIT")));
    }

    /// An unsigned JWT with these claims.
    fn jwt(claims: Value) -> String {
        let b64 = |bytes: &[u8]| {
            const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
            let mut out = String::new();
            for chunk in bytes.chunks(3) {
                let n = chunk.iter().enumerate().fold(0u32, |n, (i, &b)| n | u32::from(b) << (16 - 8 * i));
                for i in 0..=chunk.len() {
                    out.push(A[(n >> (18 - 6 * i) & 63) as usize] as char);
                }
            }
            out
        };
        format!("{}.{}.sig", b64(br#"{"alg":"none"}"#), b64(claims.to_string().as_bytes()))
    }

    #[test]
    fn codex_user_prefers_chatgpt_user_id_then_user_id_then_sub() {
        let auth = "https://api.openai.com/auth";
        let full = jwt(json!({"sub": "s-1", auth: {"chatgpt_user_id": "cu-1", "user_id": "u-1"}}));
        assert_eq!(codex_user_from_id_token(&full).as_deref(), Some("cu-1"));
        let user = jwt(json!({"sub": "s-1", auth: {"user_id": "u-1"}}));
        assert_eq!(codex_user_from_id_token(&user).as_deref(), Some("u-1"));
        assert_eq!(codex_user_from_id_token(&jwt(json!({"sub": "s-1"}))).as_deref(), Some("s-1"));
        assert_eq!(codex_user_from_id_token("not-a-jwt"), None);
        assert_eq!(base64url_decode("aGk_-w").as_deref(), Some(&[b'h', b'i', 0x3f, 0xfb][..]));
    }

    #[test]
    fn codex_account_combines_user_and_workspace() {
        let tmp = TempDir::new("codex-account");
        let id = jwt(json!({"https://api.openai.com/auth": {"chatgpt_user_id": "cu-1"}}));
        let write = |acct: &str| {
            let auth = json!({"tokens": {"access_token": "t", "account_id": acct, "id_token": id}});
            write_private(&tmp.path().join("auth.json"), &auth.to_string());
            codex_auth_from_dir(tmp.path()).ok().unwrap().account.unwrap()
        };
        let (a, b) = (write("ws-1"), write("ws-2"));
        assert_eq!(a, fingerprint("codex", "cu-1:ws-1"));
        assert_ne!(a, b);
    }

    #[test]
    fn account_ids_for_claude_antigravity_and_zed() {
        let claude = json!({"oauthAccount": {"accountUuid": "acc-1", "organizationUuid": "org-1"}});
        assert_eq!(claude_account_from(&claude), Some(fingerprint("claude", "acc-1:org-1")));
        assert_eq!(claude_account_from(&json!({})), None);
        assert_eq!(
            claude_account_file(Some("/cfg"), Path::new("/home/u")),
            PathBuf::from("/cfg/.claude.json")
        );
        assert_eq!(claude_account_file(None, Path::new("/home/u")), PathBuf::from("/home/u/.claude.json"));

        assert_eq!(
            antigravity_account_from_email("User@Example.COM "),
            Some(fingerprint("antigravity", "user@example.com"))
        );
        assert_eq!(antigravity_account_from_email("  "), None);
        assert_eq!(
            antigravity_email_from_cli_log(
                "I1205 23:15:36.041679 1 server_oauth.go:221] applyAuthResult: email=first@example.com, authMethod=consumer\n\
                 I1205 23:15:37.041679 1 server_oauth.go:221] applyAuthResult: email=second@example.com, authMethod=consumer, quotaProject=\n"
            )
            .as_deref(),
            Some("second@example.com")
        );
        assert_eq!(antigravity_email_from_cli_log("no auth line here"), None);

        let billing = json!({"result": {"subscriptionStartTime": "2026-01-02T03:04:05+00:00"}});
        let by_start = fingerprint("chatllm", "subscription:2026-01-02T03:04:05+00:00");
        assert_eq!(abacus_account_from(&billing, "key-a"), by_start);
        assert_eq!(abacus_account_from(&billing, "key-b"), by_start, "one account, two keys");
        assert_eq!(abacus_account_from(&Value::Null, "key-a"), fingerprint("chatllm", "key:key-a"));

        let sub = json!({"subscription": {"id": "sub-1"}});
        assert_eq!(zed_account_from(&sub, "cookie"), fingerprint("zed", "sub-1"));
        assert_eq!(zed_account_from(&json!({}), "cookie"), fingerprint("zed", "session:cookie"));
    }

    #[test]
    fn t3_userdata_and_antigravity_lookup_respect_t3code_home() {
        let tmp = TempDir::new("t3-userdata");
        let personal = tmp.path().join(".t3-personal/userdata");
        std::fs::create_dir_all(&personal).unwrap();
        assert_eq!(t3_userdata_from(None, None, tmp.path()).as_deref(), Some(personal.as_path()));

        let t3_home = tmp.path().join("custom-t3-home");
        let expected_ud = t3_home.join("userdata");
        assert_eq!(
            t3_userdata_from(None, Some(t3_home.to_str().unwrap()), tmp.path()).as_deref(),
            Some(expected_ud.as_path())
        );

        let explicit_ud = tmp.path().join("explicit-userdata");
        assert_eq!(
            t3_userdata_from(
                Some(explicit_ud.to_str().unwrap()),
                Some(t3_home.to_str().unwrap()),
                tmp.path()
            )
            .as_deref(),
            Some(explicit_ud.as_path())
        );

        let ag_file = expected_ud.join("providers/antigravity/inst-1/antigravity-acp/antigravity-oauth-token");
        std::fs::create_dir_all(ag_file.parent().unwrap()).unwrap();
        write_private(&ag_file, r#"{"id_token_email":"user@example.com"}"#);
        assert_eq!(find_antigravity_token_in(&expected_ud).unwrap().as_deref(), Some(ag_file.as_path()));
        assert_eq!(find_antigravity_token_in(tmp.path()), Ok(None), "no provider dir: not signed in");
        assert_eq!(
            antigravity_email_from_token_file(&ag_file).as_deref(),
            Some("user@example.com")
        );
        assert_eq!(
            t3_base_dir_from(None, Some(t3_home.to_str().unwrap()), tmp.path()).as_deref(),
            Some(t3_home.as_path())
        );
        assert_eq!(
            t3_base_dir_from(Some(expected_ud.to_str().unwrap()), None, tmp.path()).as_deref(),
            Some(t3_home.as_path())
        );
        assert_eq!(
            t3_base_dir_from(None, None, tmp.path()).as_deref(),
            Some(tmp.path().join(".t3-personal").as_path())
        );

        let secret_file = expected_ud.join("secrets/test.bin");
        std::fs::create_dir_all(secret_file.parent().unwrap()).unwrap();
        write_private(&secret_file, "  secret-val \n");
        assert_eq!(t3_secret_in(&expected_ud, "test.bin").unwrap().as_deref(), Some("secret-val"));
        assert_eq!(t3_secret_in(&expected_ud, "missing.bin"), Ok(None));
        // A secret path that cannot be read (here a directory) is an error, not a missing sign-in.
        std::fs::create_dir_all(expected_ud.join("secrets/dir.bin")).unwrap();
        assert!(t3_secret_in(&expected_ud, "dir.bin").is_err());
    }

    #[test]
    fn only_a_missing_credential_means_not_signed_in() {
        let tmp = TempDir::new("cred-errors");
        let missing = read_credential(&tmp.path().join("nope.json"), "no login").unwrap_err();
        assert_eq!((missing.message.as_str(), missing.signed_in), ("no login", false));
        // Exists but unreadable (a directory stands in for a permission error).
        let unreadable = read_credential(tmp.path(), "no login").unwrap_err();
        assert!(unreadable.signed_in && unreadable.message.starts_with("could not read"), "{unreadable:?}");
        // Codex: an unparsable auth.json is a real failure too.
        write_private(&tmp.path().join("auth.json"), "{not json");
        assert!(codex_auth_from_dir(tmp.path()).err().unwrap().signed_in);

        assert!(!keychain_failure(Some(44)).signed_in, "item not found");
        assert!(keychain_failure(Some(51)).signed_in);
        assert!(keychain_failure(None).signed_in);
    }

    #[test]
    fn cache_dir_respects_os_and_xdg_cache_home() {
        let home = Path::new("/home/tvha");
        assert_eq!(
            cache_dir_for(true, Some("/custom/cache"), home),
            PathBuf::from("/home/tvha/Library/Caches/ai-usage")
        );
        assert_eq!(
            cache_dir_for(false, None, home),
            PathBuf::from("/home/tvha/.cache/ai-usage")
        );
        assert_eq!(
            cache_dir_for(false, Some("  "), home),
            PathBuf::from("/home/tvha/.cache/ai-usage")
        );
        assert_eq!(
            cache_dir_for(false, Some("/custom/cache"), home),
            PathBuf::from("/custom/cache/ai-usage")
        );
    }

    fn write_executable(path: &Path, script: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, script).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn sample_agy_usage_json() -> Value {
        json!({
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {
                                    "id": "gemini-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "window": "weekly",
                                    "remaining_fraction": 0.43278864,
                                    "reset_time": "2026-12-08T06:54:52Z"
                                },
                                {
                                    "id": "gemini-5h",
                                    "name": "Five Hour Limit Remaining",
                                    "window": "5h",
                                    "remaining_fraction": 0.0,
                                    "reset_time": "2026-12-02T20:37:12Z"
                                }
                            ]
                        },
                        {
                            "name": "Claude and GPT models",
                            "buckets": [
                                {
                                    "id": "3p-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "window": "weekly",
                                    "remaining_fraction": 1.0,
                                    "reset_time": "2026-12-13T01:42:03Z"
                                },
                                {
                                    "id": "3p-5h",
                                    "name": "Five Hour Limit Remaining",
                                    "window": "5h",
                                    "remaining_fraction": 1.0,
                                    "reset_time": "1970-01-01T00:00:00Z"
                                }
                            ]
                        }
                    ]
                }
            }
        })
    }

    #[test]
    fn antigravity_usage_windows_parses_buckets_and_filters_untouched_resets() {
        let windows = antigravity_usage_windows(&sample_agy_usage_json()).unwrap();
        let summary: Vec<(&str, &str, i64, bool, Option<i64>)> = windows
            .iter()
            .map(|w| (w.label.as_str(), w.pool.as_deref().unwrap_or(""), w.used_percent.round() as i64, w.resets_at.is_some(), w.window_secs))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("Claude & GPT · Session (5h)", "Claude & GPT", 0, false, Some(5 * HOUR)),
                ("Claude & GPT · Weekly", "Claude & GPT", 0, false, Some(WEEK)),
                ("Gemini · Session (5h)", "Gemini", 100, true, Some(5 * HOUR)),
                ("Gemini · Weekly", "Gemini", 57, true, Some(WEEK)),
            ]
        );
        // A used bucket with Unix epoch reset_time drops resets_at.
        let epoch_used = json!({
            "status": "SUCCESS",
            "command": {"name": "usage", "data": {"groups": [{
                "name": "Custom Pool",
                "buckets": [{"id": "custom-1", "name": "Daily", "remaining_fraction": 0.5, "reset_time": "1970-01-01T00:00:00Z"}]
            }]}}
        });
        let w = antigravity_usage_windows(&epoch_used).unwrap();
        assert_eq!(w[0].label, "Custom Pool · Daily");
        assert_eq!(w[0].pool.as_deref(), Some("Custom Pool"));
        assert!(w[0].resets_at.is_none());

        assert!(antigravity_usage_windows(&json!({"status": "ERROR"})).is_err());
        assert!(antigravity_usage_windows(&json!({"status": "SUCCESS", "command": {"name": "usage", "data": {"groups": []}}})).is_err());
    }

    #[test]
    fn antigravity_executable_resolution_and_version_check() {
        assert!(!antigravity_version_supported("1.5.21"));
        assert!(antigravity_version_supported("1.5.22"));
        assert!(antigravity_version_supported("1.5.25"));
        assert!(antigravity_version_supported("1.10.0-beta.1"));
        assert!(antigravity_version_supported("2.0.0"));

        let tmp = TempDir::new("agy-resolve");
        let base = tmp.path().join(".t3-personal");
        let ud = base.join("userdata");
        let release_id = "e007426b67a3fbff14bd954c1061cb839b3229562731a5a4968448bddcf4a68c";
        let managed = base.join("tools/antigravity-acp/darwin-arm64");
        let vdir = managed.join("versions").join(release_id);
        let managed_bin = vdir.join("antigravity");
        write_executable(&managed_bin, "#!/bin/sh\nexit 0\n");
        write_private(&managed.join("active.json"), &json!({"releaseId": release_id}).to_string());
        write_private(
            &vdir.join(".install-complete.json"),
            &json!({"releaseId": release_id, "version": "1.5.25", "executable": {"name": "antigravity"}}).to_string(),
        );

        let path_dir = tmp.path().join("bin");
        let path_agy = path_dir.join("agy");
        write_executable(&path_agy, "#!/bin/sh\nexit 0\n");
        let path_env = path_dir.to_str().unwrap();

        let found = find_antigravity_executable_in(Some(&base), Some(&ud), tmp.path(), Some(path_env), "darwin-arm64").unwrap();
        assert_eq!(found, AntigravityExecutable { path: managed_bin.clone(), version: Some("1.5.25".into()) });

        // Without managed install, falls back to `agy` on PATH.
        let found_path = find_antigravity_executable_in(None, None, tmp.path(), Some(path_env), "darwin-arm64").unwrap();
        assert_eq!(found_path, AntigravityExecutable { path: path_agy, version: None });

        // Custom binaryPath in settings.json takes precedence.
        let custom_bin = tmp.path().join("custom/agy");
        write_executable(&custom_bin, "#!/bin/sh\nexit 0\n");
        write_private(
            &ud.join("settings.json"),
            &json!({"providerInstances": {"antigravity": {"driver": "antigravity", "config": {"binaryPath": "~/custom/agy"}}}}).to_string(),
        );
        let found_custom = find_antigravity_executable_in(Some(&base), Some(&ud), tmp.path(), Some(path_env), "darwin-arm64").unwrap();
        assert_eq!(found_custom, AntigravityExecutable { path: custom_bin, version: None });
    }

    #[test]
    fn antigravity_probe_handles_file_token_keychain_and_errors() {
        let tmp = TempDir::new("agy-probe");
        let payload = sample_agy_usage_json().to_string();

        // File token: copied into isolated HOME, Keychains not linked, email read from token file.
        let token_path = tmp.path().join("antigravity-oauth-token");
        write_private(&token_path, r#"{"token":"x","id_token_email":"file-user@example.com"}"#);
        let fake_agy = tmp.path().join("agy");
        write_executable(
            &fake_agy,
            &format!(
                "#!/bin/sh\n\
                 [ \"$1 $2\" = \"usage --json\" ] || exit 9\n\
                 [ -f \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token\" ] || exit 8\n\
                 [ ! -e \"$HOME/Library/Keychains\" ] || exit 7\n\
                 [ -n \"$SSH_CONNECTION\" ] || exit 6\n\
                 [ \"$AGY_CLI_DISABLE_AUTO_UPDATE\" = \"true\" ] || exit 5\n\
                 printf '%s' '{}'\n",
                payload.replace('\'', "'\\''")
            ),
        );
        let exe = AntigravityExecutable { path: fake_agy.clone(), version: Some("1.5.25".into()) };
        let report = antigravity_probe(&exe, &AntigravityAuth::FileToken(token_path.clone())).unwrap();
        assert_eq!(report.windows.len(), 4);
        assert_eq!(report.account, Some(fingerprint("antigravity", "file-user@example.com")));

        // Keychain mode: symlinks Keychains, reads email from cli.log, and cleanup never deletes target dir.
        let fake_keychains = tmp.path().join("real-keychains");
        std::fs::create_dir_all(&fake_keychains).unwrap();
        write_private(&fake_keychains.join("marker"), "keep-me");
        let kc_agy = tmp.path().join("agy-kc");
        write_executable(
            &kc_agy,
            &format!(
                "#!/bin/sh\n\
                 [ ! -e \"$HOME/.gemini/antigravity-cli/antigravity-oauth-token\" ] || exit 8\n\
                 [ \"$(cat \"$HOME/Library/Keychains/marker\")\" = \"keep-me\" ] || exit 7\n\
                 mkdir -p \"$HOME/.gemini/antigravity-cli\"\n\
                 printf 'I1205 applyAuthResult: email=kc-user@example.com, authMethod=consumer\\n' > \"$HOME/.gemini/antigravity-cli/cli.log\"\n\
                 printf '%s' '{}'\n",
                payload.replace('\'', "'\\''")
            ),
        );
        let kc_report = antigravity_probe(
            &AntigravityExecutable { path: kc_agy, version: Some("1.5.25".into()) },
            &AntigravityAuth::MacOsKeychain(fake_keychains.clone()),
        )
        .unwrap();
        assert_eq!(kc_report.account, Some(fingerprint("antigravity", "kc-user@example.com")));
        assert!(fake_keychains.join("marker").is_file(), "cleanup must unlink symlink, never touch real keychains");

        // Old version refused without running binary.
        let old_err = antigravity_probe(
            &AntigravityExecutable { path: fake_agy.clone(), version: Some("1.5.21".into()) },
            &AntigravityAuth::FileToken(token_path.clone()),
        )
        .unwrap_err();
        assert!(old_err.signed_in && old_err.message.contains("1.5.22"), "{old_err:?}");

        // Signed-out CLI error maps to signed_in = false.
        let signed_out_agy = tmp.path().join("agy-signed-out");
        write_executable(&signed_out_agy, "#!/bin/sh\necho 'Error: Please sign in to view account usage.' >&2\nexit 1\n");
        let err = antigravity_probe(
            &AntigravityExecutable { path: signed_out_agy, version: None },
            &AntigravityAuth::FileToken(token_path.clone()),
        )
        .unwrap_err();
        assert!(!err.signed_in, "{err:?}");

        // Unversioned old CLI rejecting `usage` subcommand.
        let no_usage_agy = tmp.path().join("agy-no-usage");
        write_executable(&no_usage_agy, "#!/bin/sh\necho 'Error: unexpected argument \"usage\".' >&2\nexit 1\n");
        let err = antigravity_probe(
            &AntigravityExecutable { path: no_usage_agy, version: None },
            &AntigravityAuth::FileToken(token_path.clone()),
        )
        .unwrap_err();
        assert!(err.signed_in && err.message.contains("1.5.22"), "{err:?}");

        // Timeout kills the whole process group so background helpers cannot stall pipe draining.
        let hanging_agy = tmp.path().join("agy-hang");
        write_executable(&hanging_agy, "#!/bin/sh\nsleep 30 &\nsleep 30\n");
        let start = Instant::now();
        let err = antigravity_probe_with_timeout(
            &AntigravityExecutable { path: hanging_agy, version: Some("1.5.25".into()) },
            &AntigravityAuth::FileToken(token_path.clone()),
            Duration::from_millis(300),
        )
        .unwrap_err();
        assert!(err.message.contains("timed out"), "{err:?}");
        assert!(start.elapsed() < Duration::from_secs(3), "took {:?}", start.elapsed());

        // Success path also does not hang if a background child keeps stdout/stderr open.
        let leaky_agy = tmp.path().join("agy-leaky");
        write_executable(
            &leaky_agy,
            &format!(
                "#!/bin/sh\nsleep 30 &\nprintf '%s' '{}'\n",
                payload.replace('\'', "'\\''")
            ),
        );
        let start = Instant::now();
        let leaky_report = antigravity_probe_with_timeout(
            &AntigravityExecutable { path: leaky_agy, version: Some("1.5.25".into()) },
            &AntigravityAuth::FileToken(token_path.clone()),
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(leaky_report.windows.len(), 4);
        assert!(start.elapsed() < Duration::from_secs(3), "took {:?}", start.elapsed());

        // Writing >16 KiB to stderr from the CLI process itself does not hit SIGPIPE/EPIPE.
        let noisy_agy = tmp.path().join("agy-noisy");
        write_executable(
            &noisy_agy,
            &format!(
                "#!/bin/sh\n\
                 i=0\n\
                 while [ \"$i\" -lt 500 ]; do\n\
                   printf 'W1205 noisy warning line padding padding padding %d\\n' \"$i\" >&2 || exit 42\n\
                   i=$((i + 1))\n\
                 done\n\
                 printf '%s' '{}'\n",
                payload.replace('\'', "'\\''")
            ),
        );
        let noisy_report = antigravity_probe(
            &AntigravityExecutable { path: noisy_agy, version: Some("1.5.25".into()) },
            &AntigravityAuth::FileToken(token_path.clone()),
        )
        .unwrap();
        assert_eq!(noisy_report.windows.len(), 4);

        // Relative executable paths (without climbing to `/`) are absolutized before spawning under usage_home.
        let rel_dir = PathBuf::from(format!(
            "target/ai-usage-rel-test-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        let _rel_guard = TempDir(std::env::current_dir().unwrap().join(&rel_dir));
        let rel_exe = rel_dir.join("agy");
        write_executable(
            &_rel_guard.path().join("agy"),
            &format!("#!/bin/sh\nprintf '%s' '{}'\n", payload.replace('\'', "'\\''")),
        );
        assert!(!rel_exe.is_absolute());
        assert!(find_on_path(&rel_exe.to_string_lossy(), None).unwrap().is_absolute());
        let rel_report = antigravity_probe(
            &AntigravityExecutable { path: rel_exe, version: Some("1.5.25".into()) },
            &AntigravityAuth::FileToken(token_path),
        )
        .unwrap();
        assert_eq!(rel_report.windows.len(), 4);

        // Standalone ~/.gemini token is ignored on macOS (Keychain wins) but found on Linux.
        let fake_home = tmp.path().join("home");
        let standalone = fake_home.join(".gemini/antigravity-cli/antigravity-oauth-token");
        std::fs::create_dir_all(standalone.parent().unwrap()).unwrap();
        write_private(&standalone, r#"{"token":"x"}"#);
        assert_eq!(find_antigravity_file_token(None, &fake_home, true).unwrap(), None);
        assert_eq!(find_antigravity_file_token(None, &fake_home, false).unwrap(), Some(standalone));
    }
}
