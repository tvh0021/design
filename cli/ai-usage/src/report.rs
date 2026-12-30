//! Usage data shared by every provider, plus the analysis drawn from it:
//! which windows are blocked and when a window runs out at its current pace.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// A window with less than this much left counts as blocked.
pub const BLOCKED_BELOW_REMAINING: f64 = 3.0;

#[derive(Serialize, Deserialize, Debug)]
pub struct Window {
    pub label: String,
    pub used_percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<DateTime<Utc>>,
    #[serde(rename = "window_seconds", skip_serializing_if = "Option::is_none")]
    pub window_secs: Option<i64>,
    /// The model family this window limits; `None` limits the whole provider.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default)]
    pub blocked: bool,
    /// When the window hits its limit at the current pace, if before the reset.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runs_out_at: Option<DateTime<Utc>>,
    /// Percentage points of usage ahead of an even burn across the window:
    /// used % minus the % of the window that has passed. Negative is behind
    /// pace, so the lower it is the more headroom the window has for its age.
    /// Only for windows of a day or longer whose reset time is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pace: Option<f64>,
    /// Remaining quota % divided by remaining window time %, for windows of a
    /// day or longer. Higher values mean more quota left per unit time left.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_ratio: Option<f64>,
}

impl Window {
    pub fn new(
        label: impl Into<String>,
        used: f64,
        resets_at: Option<DateTime<Utc>>,
        window_secs: Option<i64>,
    ) -> Self {
        Window {
            label: label.into(),
            used_percent: used.clamp(0.0, 100.0),
            resets_at,
            window_secs,
            pool: None,
            detail: None,
            blocked: false,
            runs_out_at: None,
            pace: None,
            remaining_ratio: None,
        }
    }

    pub fn pool(mut self, pool: impl Into<String>) -> Self {
        self.pool = Some(pool.into());
        self
    }

    pub fn detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }

    pub fn remaining(&self) -> f64 {
        100.0 - self.used_percent
    }

    /// See `pace`. Short windows are left out: a session refills before its
    /// pace could guide which account to use.
    pub fn pace_at(&self, now: DateTime<Utc>) -> Option<f64> {
        let (reset, length) = (self.resets_at?, self.window_secs?);
        if length < 24 * 3600 {
            return None;
        }
        let left = (reset - now).num_seconds().clamp(0, length);
        Some(self.used_percent - 100.0 * (length - left) as f64 / length as f64)
    }

    /// See `remaining_ratio`. A window with `0%` used and no reset time, or
    /// whose reset has already passed (e.g. a cached reading after a 429),
    /// returns `1.0` so under-spent active windows (`> 1.0`) beat it while
    /// over-spent ones (`< 1.0`) lose.
    pub fn remaining_ratio_at(&self, now: DateTime<Utc>) -> Option<f64> {
        let length = self.window_secs?;
        if length < 24 * 3600 {
            return None;
        }
        let Some(reset) = self.resets_at else {
            return (self.used_percent == 0.0).then_some(1.0);
        };
        let left = (reset - now).num_seconds();
        if left <= 0 {
            return Some(1.0);
        }
        let time_left_pct = 100.0 * left.min(length) as f64 / length as f64;
        Some(self.remaining() / time_left_pct)
    }

    /// Linear projection from the usage so far in this window. Skipped early
    /// in a window, where a few requests would swing the estimate wildly.
    fn project_run_out(&self, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        let (reset, length) = (self.resets_at?, self.window_secs?);
        if self.blocked || self.used_percent <= 0.0 {
            return None;
        }
        let left = (reset - now).num_seconds();
        let elapsed = length - left;
        if left <= 0 || elapsed < (length / 50).max(600) {
            return None;
        }
        let secs_to_full = self.remaining() / (self.used_percent / elapsed as f64);
        (secs_to_full < left as f64).then(|| now + chrono::Duration::seconds(secs_to_full as i64))
    }
}

/// A machine a report was read on. `t3_environment` names it in T3 Code.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct HostRef {
    pub name: String,
    #[serde(default)]
    pub t3_environment: Option<String>,
}

/// The `provider` of an element that reports a host it could not read.
pub const HOST_PROVIDER: &str = "Host";

#[derive(Serialize, Deserialize, Debug)]
pub struct Report {
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    #[serde(default)]
    pub windows: Vec<Window>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub advice: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// `fingerprint` of the signed-in account; `None` when it is unknown.
    #[serde(default)]
    pub account: Option<String>,
    /// A readable name for one of several accounts of a provider on one
    /// machine, as `RIT`; `None` for the only or the default one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_label: Option<String>,
    /// False when the error is only that this machine has no sign-in.
    #[serde(default = "yes")]
    pub signed_in: bool,
    /// True when the provider refused a fresh reading and this is an earlier one.
    #[serde(default)]
    pub stale: bool,
    /// The machines signed in to this account, this one first.
    #[serde(default)]
    pub hosts: Vec<HostRef>,
}

fn yes() -> bool {
    true
}

impl Default for Report {
    fn default() -> Self {
        Report {
            provider: String::new(),
            plan: None,
            windows: Vec::new(),
            notes: Vec::new(),
            advice: Vec::new(),
            error: None,
            account: None,
            account_label: None,
            signed_in: true,
            stale: false,
            hosts: Vec::new(),
        }
    }
}

/// A short, stable id for an account: the first 12 hex digits of
/// sha256("<provider>:<id>"). Only this is ever shown, never the id itself,
/// and every machine computes the same value for the same account.
pub fn fingerprint(provider: &str, id: &str) -> String {
    let digest = Sha256::digest(format!("{provider}:{id}").as_bytes());
    digest.iter().take(6).map(|b| format!("{b:02x}")).collect()
}

impl Report {
    /// Fills in the derived fields once the provider's data is in.
    pub fn finish(mut self, now: DateTime<Utc>) -> Self {
        for w in &mut self.windows {
            w.blocked = w.remaining() < BLOCKED_BELOW_REMAINING;
            w.runs_out_at = w.project_run_out(now);
            w.pace = w.pace_at(now);
            w.remaining_ratio = w.remaining_ratio_at(now);
        }
        self
    }
}

/// What a provider can be used for right now.
pub struct Status {
    /// e.g. "Claude", "Claude (not Fable)", "Antigravity (Gemini)"; `None` if nothing is usable.
    pub usable: Option<String>,
}

/// `name` is how the provider is shown, e.g. "Antigravity @rpi5".
pub fn status(r: &Report, name: &str) -> Status {
    let blocked: Vec<&Window> = r.windows.iter().filter(|w| w.blocked).collect();
    if r.error.is_some() || r.windows.is_empty() {
        return Status { usable: None };
    }

    let mut pools: Vec<&str> = Vec::new();
    for p in r.windows.iter().filter_map(|w| w.pool.as_deref()) {
        if !pools.contains(&p) {
            pools.push(p);
        }
    }
    let pool_blocked = |p: &str| blocked.iter().any(|w| w.pool.as_deref() == Some(p));
    let (blocked_pools, open_pools): (Vec<&str>, Vec<&str>) = pools.iter().partition(|p| pool_blocked(p));
    let wide_blocked: Vec<&&Window> = blocked.iter().filter(|w| w.pool.is_none()).collect();
    let has_wide = r.windows.iter().any(|w| w.pool.is_none());

    let usable = if !wide_blocked.is_empty() {
        None
    } else if has_wide && blocked_pools.is_empty() {
        Some(name.to_string())
    } else if has_wide {
        Some(format!("{name} (not {})", blocked_pools.join(", ")))
    } else if open_pools.is_empty() {
        None
    } else {
        Some(format!("{name} ({})", open_pools.join(", ")))
    };

    Status { usable }
}

/// Time from now until `t`: "45m", "3h 10m", "4d 18h".
pub fn until(t: DateTime<Utc>) -> String {
    span((t - Utc::now()).num_seconds())
}

/// Time since `t`, in the same form.
pub fn ago(t: DateTime<Utc>) -> String {
    span((Utc::now() - t).num_seconds())
}

fn span(secs: i64) -> String {
    let mins = (secs.max(0) + 59) / 60;
    let (d, h, m) = (mins / 1440, mins % 1440 / 60, mins % 60);
    match (d, h) {
        (0, 0) => format!("{m}m"),
        (0, _) => format!("{h}h {m}m"),
        _ => format!("{d}d {h}h"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    const HOUR: i64 = 3600;

    /// A finished window `elapsed_h` hours into a `len_h`-hour window.
    fn win(label: &str, used: f64, elapsed_h: i64, len_h: i64) -> Window {
        Window::new(label, used, Some(Utc::now() + Duration::hours(len_h - elapsed_h)), Some(len_h * HOUR))
    }

    fn report(windows: Vec<Window>) -> Report {
        Report { provider: "P".into(), windows, ..Default::default() }.finish(Utc::now())
    }

    #[test]
    fn blocked_below_three_percent_remaining() {
        let r = report(vec![win("a", 97.0, 1, 5), win("b", 97.5, 1, 5)]);
        assert!(!r.windows[0].blocked);
        assert!(r.windows[1].blocked);
    }

    #[test]
    fn projects_run_out_only_when_before_reset() {
        // 50% used 2h into a 5h window: 100% at 4h, before the 5h reset.
        let r = report(vec![win("fast", 50.0, 2, 5), win("slow", 20.0, 2, 5)]);
        let out = r.windows[0].runs_out_at.expect("projected");
        let hours_left = (out - Utc::now()).num_minutes() as f64 / 60.0;
        assert!((hours_left - 2.0).abs() < 0.05, "{hours_left}");
        assert!(r.windows[1].runs_out_at.is_none());
    }

    #[test]
    fn no_projection_early_in_window_or_when_blocked() {
        let early = Window::new("early", 30.0, Some(Utc::now() + Duration::minutes(295)), Some(5 * HOUR));
        let r = report(vec![early, win("blocked", 99.0, 1, 5)]);
        assert!(r.windows.iter().all(|w| w.runs_out_at.is_none()));
    }

    #[test]
    fn pace_is_used_minus_elapsed_for_long_windows_only() {
        // 41% used 42h (25%) into a week: 16 points ahead of an even burn.
        let r = report(vec![win("Weekly", 41.0, 42, 168), win("Session", 80.0, 1, 5), win("Quiet", 10.0, 84, 168)]);
        assert!((r.windows[0].pace.unwrap() - 16.0).abs() < 0.1);
        assert!(r.windows[1].pace.is_none());
        assert!((r.windows[2].pace.unwrap() + 40.0).abs() < 0.1);
        // No reset time (an untouched window): no pace.
        assert!(Window::new("Weekly", 0.0, None, Some(168 * HOUR)).pace_at(Utc::now()).is_none());
    }

    #[test]
    fn remaining_ratio_ranks_expiring_headroom_above_low_raw_usage() {
        let now = Utc::now();
        let at = |used: f64, left_secs: i64| {
            Window::new("Weekly", used, Some(now + Duration::seconds(left_secs)), Some(168 * HOUR))
                .remaining_ratio_at(now)
        };
        // 95% used with 2% of the week left (2.5x) beats 8% used with 83% left (1.11x).
        let end_of_week = at(95.0, 168 * HOUR * 2 / 100).unwrap();
        let fresh_week = at(8.0, 168 * HOUR * 83 / 100).unwrap();
        assert!((end_of_week - 2.5).abs() < 0.01, "{end_of_week}");
        assert!((fresh_week - 1.108).abs() < 0.01, "{fresh_week}");
        assert!(end_of_week > fresh_week);
        // 0% with no reset time and expired windows score 1.0; partial without reset and short windows are None.
        assert_eq!(Window::new("Weekly", 0.0, None, Some(168 * HOUR)).remaining_ratio_at(now), Some(1.0));
        assert_eq!(at(10.0, -1), Some(1.0));
        assert!(Window::new("Weekly", 10.0, None, Some(168 * HOUR)).remaining_ratio_at(now).is_none());
        assert!(Window::new("Session", 20.0, Some(now + Duration::hours(2)), Some(5 * HOUR)).remaining_ratio_at(now).is_none());
    }

    #[test]
    fn provider_wide_block_makes_nothing_usable() {
        let r = report(vec![win("Session", 100.0, 4, 5), win("Weekly", 10.0, 24, 168)]);
        let s = status(&r, "P");
        assert!(s.usable.is_none());
    }

    #[test]
    fn blocked_scoped_pool_is_excluded() {
        let r = report(vec![win("Weekly", 10.0, 24, 168), win("Weekly · Fable", 99.0, 24, 168).pool("Fable")]);
        let s = status(&r, "P");
        assert_eq!(s.usable.as_deref(), Some("P (not Fable)"));
    }

    #[test]
    fn independent_pools_list_the_open_ones() {
        let r = report(vec![
            win("Gemini · Weekly", 82.0, 48, 168).pool("Gemini"),
            win("Claude & GPT · Session", 100.0, 3, 5).pool("Claude & GPT"),
        ]);
        let s = status(&r, "P");
        assert_eq!(s.usable.as_deref(), Some("P (Gemini)"));
        assert_eq!(status(&r, "P @rpi5").usable.as_deref(), Some("P @rpi5 (Gemini)"));
    }

    #[test]
    fn fingerprint_is_stable_and_short() {
        // sha256("claude:test-account") starts with these digits on every machine.
        assert_eq!(fingerprint("claude", "test-account"), "953b5665cc1e");
        assert_ne!(fingerprint("codex", "test-account"), fingerprint("claude", "test-account"));
    }

    #[test]
    fn report_json_keeps_old_fields_and_reads_back() {
        let r = Report { provider: "Zed".into(), ..Default::default() };
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["account"], serde_json::Value::Null);
        assert_eq!(v["signed_in"], true);
        assert!(v.get("plan").is_none() && v.get("error").is_none());
        // An element without the new fields still parses, as signed in.
        let old: Report = serde_json::from_str(r#"{"provider":"Codex","windows":[]}"#).unwrap();
        assert!(old.signed_in && old.account.is_none() && old.account_label.is_none() && old.hosts.is_empty());
    }
}
