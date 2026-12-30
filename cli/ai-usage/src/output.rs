//! Terminal rendering: the summary, the per-provider detail and the compact form.

use crate::hosts::tag;
use crate::report::{BLOCKED_BELOW_REMAINING, HOST_PROVIDER, Report, Window, status, until};
use chrono::{DateTime, Utc};

pub struct Painter {
    pub color: bool,
}

impl Painter {
    fn paint(&self, code: &str, s: &str) -> String {
        if self.color { format!("\x1b[{code}m{s}\x1b[0m") } else { s.to_string() }
    }

    fn level(&self, used: f64, s: &str) -> String {
        let code = match used {
            p if p >= 90.0 => "31",
            p if p >= 70.0 => "33",
            _ => "32",
        };
        self.paint(code, s)
    }
}

/// The provider's name with its account label (`Codex · RIT`), tagged with
/// its hosts when not every reachable host has this account (`Antigravity
/// @rpi5`); for a host error, the host's name.
fn name(r: &Report, reachable: &[String]) -> String {
    if r.provider == HOST_PROVIDER {
        let names: Vec<&str> = r.hosts.iter().map(|h| h.name.as_str()).collect();
        return names.join(",");
    }
    let label = r.account_label.as_deref().map(|l| format!(" · {l}")).unwrap_or_default();
    format!("{}{label}{}", r.provider, tag(r, reachable))
}

/// What can be used now, then the compact line for every provider.
/// `reachable` names every host that was read.
pub fn print_summary(reports: &[Report], reachable: &[String], p: &Painter) {
    let usable: Vec<String> = reports.iter().filter_map(|r| status(r, &name(r, reachable)).usable).collect();
    let none = p.paint("2", "nothing");
    let usable = if usable.is_empty() { none } else { usable.join(", ") };
    println!("{} {}", p.paint("1", "Usable now:"), p.paint("32", &usable));
    print_compact(reports, reachable, p);
}

pub fn print_report(r: &Report, reachable: &[String], p: &Painter) {
    if r.provider == HOST_PROVIDER {
        println!("{}", p.paint("1", &name(r, reachable)));
        println!("  {}", p.paint("33", r.error.as_deref().unwrap_or("unavailable")));
        return;
    }
    let plan = r.plan.as_deref().map(|plan| format!(" ({plan})")).unwrap_or_default();
    println!("{}{}", p.paint("1", &name(r, reachable)), p.paint("2", &plan));
    if let Some(err) = &r.error {
        println!("  {}", p.paint("33", &format!("unavailable: {err}")));
    }
    let width = r.windows.iter().map(|w| w.label.chars().count()).max().unwrap_or(0);
    for w in &r.windows {
        let filled = ((w.used_percent / 5.0).round() as usize).min(20);
        let bar = format!("{}{}", "█".repeat(filled), "░".repeat(20 - filled));
        let mut line = format!(
            "  {:<width$}  {}  {:>4}",
            w.label,
            p.level(w.used_percent, &bar),
            format!("{:.0}%", w.used_percent),
        );
        if let Some(d) = &w.detail {
            line.push_str(&format!("  {d}"));
        }
        if w.blocked {
            line.push_str(&format!("  {}", p.paint("31", "blocked")));
        }
        if let Some(t) = w.resets_at {
            line.push_str(&p.paint("2", &format!("  resets in {}", until(t))));
        }
        let now = Utc::now();
        if let Some(pace) = w.pace_at(now) {
            let pts = pace.round() as i64;
            let side = if pts > 0 { "ahead of" } else { "behind" };
            let text = if pts == 0 { "on pace".to_string() } else { format!("{} pts {side} pace", pts.abs()) };
            let ratio = w.remaining_ratio_at(now).map(|r| format!(" ({r:.2}x left/time)")).unwrap_or_default();
            line.push_str(&p.paint("2", &format!("  {text}{ratio}")));
        }
        if let Some(t) = w.runs_out_at {
            line.push_str(&format!("  {}", p.paint("33", &format!("runs out in ~{} at this pace", until(t)))));
        }
        println!("{line}");
    }
    for note in &r.notes {
        println!("  {}", p.paint("2", note));
    }
    for advice in &r.advice {
        println!("  {}", p.paint("33", &format!("→ {advice}")));
    }
}

/// One line per provider with every window's usage and time to reset, as
/// `98% - 1h11m`. A window of a day or longer also shows its remaining-to-time
/// ratio, as `73% (2.42x) - 18h44m` (remaining % / time-left %).
/// Provider-wide windows come first, then each pool with several
/// windows as `Pool: a% - 3h2m, b% - 4d1h0m`, then single-window model caps as
/// `Model: c% - 2d3h4m`. When a provider has several accounts, `Pick` lines
/// at the end name the highest-ratio usable account for each scope.
/// `Provider: ?` when it could not be read, and `host: why` for a host that
/// could not be read.
pub fn print_compact(reports: &[Report], reachable: &[String], p: &Painter) {
    for line in compact_lines(reports, reachable, p) {
        println!("{line}");
    }
}

fn compact_lines(reports: &[Report], reachable: &[String], p: &Painter) -> Vec<String> {
    compact_lines_at(reports, reachable, p, Utc::now())
}

fn compact_lines_at(reports: &[Report], reachable: &[String], p: &Painter, now: DateTime<Utc>) -> Vec<String> {
    let mut lines = Vec::new();
    for r in reports {
        let name = name(r, reachable);
        if r.provider == HOST_PROVIDER {
            lines.push(p.paint("33", &format!("{name}: {}", r.error.as_deref().unwrap_or("unavailable"))));
            continue;
        }
        if r.error.is_some() {
            lines.push(p.paint("33", &format!("{name}: ?")));
            continue;
        }
        let cell = |w: &Window| {
            let pct = p.level(w.used_percent, &format!("{:.0}%", w.used_percent));
            let ratio = w.remaining_ratio_at(now).map(|x| format!(" ({x:.2}x)")).unwrap_or_default();
            match w.resets_at {
                Some(t) => format!("{pct}{ratio} - {}", countdown_from(t, now)),
                None => format!("{pct}{ratio}"),
            }
        };
        let mut parts: Vec<String> = r.windows.iter().filter(|w| w.pool.is_none()).map(cell).collect();
        let mut pools: Vec<&str> = Vec::new();
        for pool in r.windows.iter().filter_map(|w| w.pool.as_deref()) {
            if !pools.contains(&pool) {
                pools.push(pool);
            }
        }
        let mut singles = Vec::new();
        for pool in pools {
            let cells: Vec<String> =
                r.windows.iter().filter(|w| w.pool.as_deref() == Some(pool)).map(cell).collect();
            let line = format!("{pool}: {}", cells.join(", "));
            if cells.len() == 1 { singles.push(line) } else { parts.push(line) }
        }
        parts.extend(singles);
        lines.push(format!("{}: {}", p.paint("1", &name), parts.join(", ")));
    }
    lines.extend(pick_lines(reports, reachable, p, now));
    lines
}

fn short_name(r: &Report, reachable: &[String]) -> String {
    let full = name(r, reachable);
    let prefix = format!("{} · ", r.provider);
    if r.account_label.is_some() {
        full.strip_prefix(&prefix).unwrap_or(&full).to_string()
    } else {
        full
    }
}

fn is_long_window(w: &Window) -> bool {
    w.window_secs.is_some_and(|s| s >= 24 * 3600)
}

fn is_blocked(w: &Window, now: DateTime<Utc>) -> bool {
    if w.resets_at.is_some_and(|t| t <= now) {
        return false;
    }
    w.blocked || w.remaining() < BLOCKED_BELOW_REMAINING
}

/// Rank usable accounts for each provider with more than one account by their
/// lowest `remaining_ratio` across the windows limiting each scope.
fn pick_lines(reports: &[Report], reachable: &[String], p: &Painter, now: DateTime<Utc>) -> Vec<String> {
    let mut providers: Vec<&str> = Vec::new();
    for r in reports {
        if r.provider != HOST_PROVIDER && !providers.contains(&r.provider.as_str()) {
            providers.push(&r.provider);
        }
    }
    let mut lines = Vec::new();
    for provider in providers {
        let group: Vec<&Report> = reports.iter().filter(|r| r.provider == provider).collect();
        if group.len() < 2 {
            continue;
        }
        let has_wide = group.iter().any(|r| r.windows.iter().any(|w| w.pool.is_none() && is_long_window(w)));
        let mut scopes: Vec<Option<&str>> = Vec::new();
        if has_wide {
            scopes.push(None);
        }
        for w in group.iter().flat_map(|r| &r.windows) {
            if let Some(pool) = w.pool.as_deref()
                && is_long_window(w)
                && !scopes.contains(&Some(pool))
            {
                scopes.push(Some(pool));
            }
        }
        for scope in scopes {
            let mut ranked: Vec<(String, f64)> = Vec::new();
            let mut unread: Vec<String> = Vec::new();
            for r in &group {
                if r.error.is_some() {
                    unread.push(short_name(r, reachable));
                    continue;
                }
                if r.windows.is_empty() {
                    continue;
                }
                if r.windows.iter().any(|w| w.pool.is_none() && is_blocked(w, now)) {
                    continue;
                }
                let scoped_windows: Vec<&Window> =
                    r.windows.iter().filter(|w| scope.is_some_and(|s| w.pool.as_deref() == Some(s))).collect();
                if scope.is_some() && !has_wide && scoped_windows.is_empty() {
                    continue;
                }
                if scoped_windows.iter().any(|w| is_blocked(w, now)) {
                    continue;
                }
                let ratio = r
                    .windows
                    .iter()
                    .filter(|w| w.pool.is_none() || scope.is_some_and(|s| w.pool.as_deref() == Some(s)))
                    .filter_map(|w| w.remaining_ratio_at(now))
                    .reduce(f64::min);
                if let Some(score) = ratio {
                    ranked.push((short_name(r, reachable), score));
                }
            }
            ranked.sort_by(|a, b| b.1.total_cmp(&a.1));
            let label = match scope {
                None => format!("Pick {provider}:"),
                Some(pool) => format!("Pick {provider} ({pool}):"),
            };
            let unread_note = if unread.is_empty() {
                String::new()
            } else {
                format!("; {} unread", unread.join(", "))
            };
            let body = match ranked.as_slice() {
                [] if unread.is_empty() => "none usable".to_string(),
                [] => format!("none readable ({} unread)", unread.join(", ")),
                [(only, score)] if unread.is_empty() => format!("{only} ({score:.2}x, only usable)"),
                [(only, score)] => format!("{only} ({score:.2}x, only readable{unread_note})"),
                [(first, top), rest @ ..] => {
                    let tied_count = 1 + rest.iter().take_while(|(_, s)| (top - s).abs() < 0.005).count();
                    if tied_count >= 2 {
                        let tied = ranked[..tied_count].iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>().join(", ");
                        let trailing = &ranked[tied_count..];
                        if trailing.is_empty() {
                            format!("tie at {top:.2}x ({tied}{unread_note})")
                        } else {
                            let others = trailing.iter().map(|(n, s)| format!("{n} {s:.2}x")).collect::<Vec<_>>().join(", ");
                            format!("tie at {top:.2}x ({tied}) vs {others}{unread_note}")
                        }
                    } else {
                        let others = rest.iter().map(|(n, s)| format!("{n} {s:.2}x")).collect::<Vec<_>>().join(", ");
                        format!("{first} ({top:.2}x vs {others}{unread_note})")
                    }
                }
            };
            lines.push(format!("{} {body}", p.paint("1", &label)));
        }
    }
    lines
}

/// Time until `t` with no spaces and every unit down to minutes: "11m", "1h11m", "5d1h3m".
fn countdown_from(t: DateTime<Utc>, now: DateTime<Utc>) -> String {
    let mins = ((t - now).num_seconds().max(0) + 59) / 60;
    let (d, h, m) = (mins / 1440, mins % 1440 / 60, mins % 60);
    match (d, h) {
        (0, 0) => format!("{m}m"),
        (0, _) => format!("{h}h{m}m"),
        _ => format!("{d}d{h}h{m}m"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hosts::merge;
    use crate::report::HostRef;

    fn on(hosts: &[&str], provider: &str, used: f64) -> Report {
        Report {
            provider: provider.into(),
            windows: vec![Window::new("Weekly", used, None, None)],
            hosts: hosts.iter().map(|h| HostRef { name: h.to_string(), t3_environment: None }).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn compact_tags_accounts_not_on_every_host() {
        let reports = vec![
            on(&["mac", "rpi5"], "Claude", 10.0),
            on(&["mac"], "Antigravity", 20.0),
            on(&["rpi5"], "Antigravity", 30.0),
        ];
        let p = Painter { color: false };
        let both = ["mac".to_string(), "rpi5".to_string()];
        assert_eq!(
            compact_lines(&reports, &both, &p),
            ["Claude: 10%", "Antigravity @mac: 20%", "Antigravity @rpi5: 30%"]
        );
        // One host read: no tags, as before.
        assert_eq!(compact_lines(&reports[..2], &both[..1], &p), ["Claude: 10%", "Antigravity: 20%"]);
    }

    #[test]
    fn compact_shows_ratio_and_picks_highest_headroom_per_scope() {
        let now = Utc::now();
        let hours = |h| Some(now + chrono::Duration::hours(h));
        let team = Report {
            provider: "Claude".into(),
            account_label: Some("Team".into()),
            windows: vec![
                Window::new("Session (5h)", 8.0, hours(1), Some(5 * 3600)),
                Window::new("Weekly", 8.0, hours(140), Some(168 * 3600)),
                Window::new("Weekly · Fable", 3.0, hours(140), Some(168 * 3600)).pool("Fable"),
            ],
            ..Default::default()
        };
        let personal = Report {
            provider: "Claude".into(),
            account_label: Some("Personal".into()),
            windows: vec![
                Window::new("Session (5h)", 13.0, hours(1), Some(5 * 3600)),
                Window::new("Weekly", 73.0, hours(18), Some(168 * 3600)),
                Window::new("Weekly · Fable", 84.0, hours(18), Some(168 * 3600)).pool("Fable"),
            ],
            ..Default::default()
        };
        let blocked_fable = Report {
            provider: "Claude".into(),
            account_label: Some("Backup".into()),
            windows: vec![
                Window::new("Weekly", 98.0, hours(10), Some(168 * 3600)),
                Window::new("Weekly · Fable", 10.0, hours(10), Some(168 * 3600)).pool("Fable"),
            ],
            ..Default::default()
        };
        let lines = compact_lines_at(&[team, personal, blocked_fable], &[], &Painter { color: false }, now);
        assert_eq!(lines[0], "Claude · Team: 8% - 1h0m, 8% (1.10x) - 5d20h0m, Fable: 3% (1.16x) - 5d20h0m");
        assert_eq!(lines[1], "Claude · Personal: 13% - 1h0m, 73% (2.52x) - 18h0m, Fable: 84% (1.49x) - 18h0m");
        assert_eq!(lines[3], "Pick Claude: Personal (2.52x vs Team 1.10x)");
        assert_eq!(lines[4], "Pick Claude (Fable): Personal (1.49x vs Team 1.10x)");
    }

    #[test]
    fn pick_handles_independent_pools_and_untouched_ties() {
        let now = Utc::now();
        let agy = |host: &str, gemini_used: f64| Report {
            provider: "Antigravity".into(),
            windows: vec![
                Window::new("Claude & GPT · Weekly", 0.0, None, Some(168 * 3600)).pool("Claude & GPT"),
                Window::new("Gemini · Weekly", gemini_used, Some(now + chrono::Duration::hours(84)), Some(168 * 3600))
                    .pool("Gemini"),
            ],
            hosts: vec![HostRef { name: host.to_string(), t3_environment: None }],
            ..Default::default()
        };
        let both = ["mac".to_string(), "rpi5".to_string()];
        let lines = compact_lines_at(&[agy("mac", 12.0), agy("rpi5", 1.0)], &both, &Painter { color: false }, now);
        assert_eq!(lines[2], "Pick Antigravity (Claude & GPT): tie at 1.00x (Antigravity @mac, Antigravity @rpi5)");
        assert_eq!(lines[3], "Pick Antigravity (Gemini): Antigravity @rpi5 (1.98x vs Antigravity @mac 1.76x)");
    }

    #[test]
    fn pick_treats_expired_windows_as_reset_and_labels_unread_accounts() {
        let now = Utc::now();
        let past = Some(now - chrono::Duration::minutes(6));
        let later = Some(now + chrono::Duration::hours(84));
        let expired = Report {
            provider: "Claude".into(),
            account_label: Some("A".into()),
            windows: vec![
                Window::new("Session (5h)", 98.0, past, Some(5 * 3600)),
                Window::new("Weekly", 50.0, past, Some(168 * 3600)),
            ],
            ..Default::default()
        };
        let active = Report {
            provider: "Claude".into(),
            account_label: Some("B".into()),
            windows: vec![Window::new("Weekly", 60.0, later, Some(168 * 3600))],
            ..Default::default()
        };
        let lines = compact_lines_at(&[expired, active], &[], &Painter { color: false }, now);
        assert_eq!(lines[2], "Pick Claude: A (1.00x vs B 0.80x)");

        let codex_ok = Report {
            provider: "Codex".into(),
            account_label: Some("Personal".into()),
            windows: vec![Window::new("Weekly", 10.0, later, Some(168 * 3600))],
            ..Default::default()
        };
        let codex_err = Report {
            provider: "Codex".into(),
            account_label: Some("RIT".into()),
            error: Some("token expired".into()),
            ..Default::default()
        };
        let codex_lines = compact_lines_at(&[codex_ok, codex_err], &[], &Painter { color: false }, now);
        assert_eq!(codex_lines[2], "Pick Codex: Personal (1.80x, only readable; RIT unread)");
    }

    #[test]
    fn compact_shows_host_errors_and_json_stays_an_array() {
        let mac = vec![on(&["mac"], "Claude", 10.0)];
        let rpi5 = HostRef { name: "rpi5".into(), t3_environment: Some("rpi5".into()) };
        let reports = merge(mac, vec![(rpi5, Err("unreachable (timeout)".into()))]);
        let p = Painter { color: false };
        assert_eq!(
            compact_lines(&reports, &["mac".to_string()], &p),
            ["Claude: 10%", "rpi5: unreachable (timeout)"]
        );
        let json = serde_json::to_value(&reports).unwrap();
        let elements = json.as_array().expect("top level is an array");
        assert_eq!(
            elements[1],
            serde_json::json!({
                "provider": "Host",
                "windows": [],
                "error": "unreachable (timeout)",
                "account": null,
                "signed_in": true,
                "stale": false,
                "hosts": [{"name": "rpi5", "t3_environment": "rpi5"}]
            })
        );
    }
}
