//! Default locations. XDG variables win when set; otherwise the Linux-style
//! defaults are used on every platform (including macOS).

use anyhow::{Context, Result};
use std::path::PathBuf;

pub const APP: &str = "usage-habit-report";

fn home() -> Result<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .context("HOME is not set")
}

fn xdg(var: &str, fallback: &[&str]) -> Result<PathBuf> {
    match std::env::var_os(var) {
        Some(v) if !v.is_empty() => Ok(PathBuf::from(v)),
        _ => Ok(fallback.iter().fold(home()?, |p, s| p.join(s))),
    }
}

/// `~/.local/share/usage-habit-report`
pub fn data_dir() -> Result<PathBuf> {
    Ok(xdg("XDG_DATA_HOME", &[".local", "share"])?.join(APP))
}

/// `~/.config/usage-habit-report`
pub fn config_dir() -> Result<PathBuf> {
    Ok(xdg("XDG_CONFIG_HOME", &[".config"])?.join(APP))
}

/// `~/.local/share/usage-habit-report/usage.db`
pub fn default_db() -> Result<PathBuf> {
    Ok(data_dir()?.join("usage.db"))
}

/// `~/.claude/projects`
pub fn claude_projects() -> Result<PathBuf> {
    Ok(home()?.join(".claude").join("projects"))
}

/// Every configured Claude Code projects directory: `~/.claude`, `$CLAUDE_CONFIG_DIR`
/// when set, and any additional homes named in
/// `$XDG_CONFIG_HOME/ai-usage/claude-accounts.json` (canonicalized to avoid duplicates).
pub fn claude_projects_dirs() -> Result<Vec<PathBuf>> {
    let home_dir = home()?;
    let mut homes: Vec<PathBuf> = Vec::new();
    let mut seen: Vec<PathBuf> = Vec::new();
    let mut push_home = |path: PathBuf| {
        let key = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
        if !seen.contains(&key) {
            seen.push(key);
            homes.push(path);
        }
    };
    push_home(home_dir.join(".claude"));
    if let Some(v) = std::env::var_os("CLAUDE_CONFIG_DIR")
        && !v.is_empty()
    {
        push_home(PathBuf::from(v));
    }
    let accounts_file = xdg("XDG_CONFIG_HOME", &[".config"])?
        .join("ai-usage")
        .join("claude-accounts.json");
    match std::fs::read_to_string(&accounts_file) {
        Ok(text) => match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(parsed) => {
                if let Some(list) = parsed["accounts"].as_array() {
                    for entry in list {
                        let Some(raw) =
                            entry["home"].as_str().map(str::trim).filter(|s| !s.is_empty())
                        else {
                            continue;
                        };
                        let path = if let Some(rest) = raw.strip_prefix("~/") {
                            home_dir.join(rest)
                        } else if raw == "~" {
                            home_dir.clone()
                        } else {
                            PathBuf::from(raw)
                        };
                        push_home(path);
                    }
                }
            }
            Err(err) => {
                eprintln!(
                    "warning: ignoring unreadable {}: {err}",
                    accounts_file.display()
                );
            }
        },
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
            eprintln!(
                "warning: ignoring unreadable {}: {err}",
                accounts_file.display()
            );
        }
        Err(_) => {}
    }
    Ok(homes.into_iter().map(|h| h.join("projects")).collect())
}

/// Override only this application's configuration file, never a harness config.
pub fn config_file() -> Result<PathBuf> {
    match std::env::var_os("USAGE_HABIT_REPORT_CONFIG") {
        Some(path) => Ok(PathBuf::from(path)),
        None => Ok(config_dir()?.join("config.toml")),
    }
}
