//! The secondary page: what each subscription buys. Uses the same masthead,
//! color tokens, and zero-JS pure-CSS tabs as the main dashboard (`html`),
//! populated with the historical figures of `value`.

use super::data::StoreFacts;
pub(super) use super::html::display_tool;
use super::html::{Audience, esc, fmt_int, masthead, section};
use crate::value::{
    self, Capacity, Finding, MonthValue, Run, ToolValue, ValueReport, WindowEstimate,
};
use std::fmt::Write;

/// Everything the page shows, already computed; no database here.
#[derive(Debug, Clone)]
pub struct ValuePage {
    pub audience: Audience,
    /// "Tue 20 Oct 2026, 00:56"
    pub now_label: String,
    /// "UTC-04:00"
    pub tz_label: String,
    pub facts: StoreFacts,
    pub report: ValueReport,
    /// Local clock labels of each run's start and end, in `report` order:
    /// `[tool][window][run] = (start, end)`.
    pub run_labels: Vec<Vec<Vec<(String, String)>>>,
    pub rates_fetched_at: Option<String>,
    pub load_ms: f64,
}

/// The fewest full windows a month needs for its per-window average to be
/// drawn on the public page.
const PUBLIC_DRIFT_RUNS: i64 = 3;

impl ValuePage {
    /// Round every dollar figure for the public export, as the main page does.
    pub fn round_costs(&mut self) {
        fn r(c: &mut Option<f64>) {
            *c = c.map(f64::round);
        }
        fn cap(c: &mut Capacity) {
            r(&mut c.estimated_cost_usd);
            r(&mut c.reference_cost_usd);
        }
        r(&mut self.report.combined.pace_monthly_cost_usd);
        for t in &mut self.report.tools {
            r(&mut t.mean_monthly_cost_usd);
            if let Some(p) = &mut t.pace {
                r(&mut p.monthly_cost_usd);
            }
            if let Some(c) = &mut t.credits {
                r(&mut c.credit_funded.estimated_cost_usd);
            }
            for w in &mut t.windows {
                for run in &mut w.runs {
                    r(&mut run.usage.estimated_cost_usd);
                    cap(&mut run.per_window);
                }
                for c in [&mut w.per_window, &mut w.lower_bound]
                    .into_iter()
                    .flatten()
                {
                    cap(c);
                }
                for d in &mut w.drift {
                    cap(&mut d.per_window);
                }
                for m in &mut w.by_model {
                    m.median_cost_usd = m.median_cost_usd.round();
                    m.min_cost_usd = m.min_cost_usd.round();
                    m.max_cost_usd = m.max_cost_usd.round();
                }
                if let Some(s) = &mut w.spread {
                    r(&mut s.cost_min);
                    r(&mut s.cost_median);
                    r(&mut s.cost_max);
                }
            }
            for m in &mut t.months {
                r(&mut m.usage.estimated_cost_usd);
                r(&mut m.projected_cost_usd);
                r(&mut m.credit_funded_cost_usd);
            }
        }
    }

    /// For the public export: drop each run's start and end time, which place
    /// usage on a day and an hour, and state the generation day without a clock.
    /// The window estimates and monthly figures built from the runs stay.
    /// A tool's first month loses its projection: cost over projected cost is
    /// the share of the month with history, which gives away its first day.
    pub fn drop_habit_detail(&mut self, generated: String) {
        self.run_labels.clear();
        for t in &mut self.report.tools {
            for w in &mut t.windows {
                w.runs.clear();
                // The busiest five hours or seven days at any offset is a
                // figure for one stretch of days, so it goes too.
                w.lower_bound = None;
                // A month drawn from one or two full windows is close to
                // the cost of a single one, so it goes too.
                w.drift.retain(|d| d.runs >= PUBLIC_DRIFT_RUNS);
                // The lowest and highest window of a model are single
                // windows too. The median and the count stay.
                for m in &mut w.by_model {
                    m.min_cost_usd = m.median_cost_usd;
                    m.max_cost_usd = m.median_cost_usd;
                }
                w.spread = None;
            }
            if let Some(first) = t.months.first_mut() {
                first.projected_cost_usd = None;
            }
        }
        self.now_label = generated;
        self.tz_label.clear();
    }

    /// "$1,305" in the public export, "$1,305.27" locally.
    pub(super) fn usd(&self, cost: Option<f64>) -> String {
        let Some(c) = cost else {
            return NO_DATA.into();
        };
        if self.audience.is_public() {
            return value::dollars(c);
        }
        let cents = (c.abs() * 100.0).round() as i64;
        format!(
            "{}${}.{:02}",
            if c < 0.0 && cents > 0 { "-" } else { "" },
            fmt_int(cents / 100),
            cents % 100
        )
    }
}

/// "3.63B" for billions, "12.3M" for millions, plain thousands below that.
fn fmt_tokens(n: f64) -> String {
    if n >= 1e9 {
        format!("{:.2}B", n / 1e9)
    } else if n >= 1e6 {
        format!("{:.1}M", n / 1e6)
    } else {
        fmt_int(n.round() as i64)
    }
}

/// The mark for a cell with too little data to fill, explained by
/// [`noted`] under its table.
const NO_DATA: &str = "*";

/// The mark on a price weighted over plans that changed. Not [`NO_DATA`]'s
/// asterisk: a cell can carry both, and each has its own note.
const WEIGHTED_MARK: &str = "<sup class=\"fn-mark\">&Dagger;</sup>";

/// `tables` with a "not enough data" note when any cell holds [`NO_DATA`].
fn noted(mut tables: String) -> String {
    if tables.contains(">*</td>") {
        tables.push_str("<p class=\"note\">* Not enough data.</p>");
    }
    tables
}

fn fmt_x(x: Option<f64>) -> String {
    x.map_or(NO_DATA.into(), |x| format!("{x:.1}&times;"))
}

fn tool_name(tool: &str) -> String {
    format!(
        "<span class=\"tool\" data-tool=\"{0}\">{0}</span>",
        esc(tool)
    )
}

fn tool_display_span(tool: &str) -> String {
    format!(
        "<span class=\"tool\" data-tool=\"{}\">{}</span>",
        esc(tool),
        esc(display_tool(tool))
    )
}

fn token_total(u: &crate::query::Tokens) -> f64 {
    (u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens)
        as f64
}

fn price(t: &ToolValue, p: &ValuePage) -> String {
    let sub = &t.subscription;
    match (sub.monthly_usd, sub.paid_monthly_usd) {
        (Some(c), Some(paid)) if (c - paid).abs() >= 0.005 => format!(
            "{} list &middot; {} paid per month",
            p.usd(Some(c)),
            p.usd(Some(paid))
        ),
        (Some(c), _) => format!("{} per month", p.usd(Some(c))),
        (None, _) => "no price set".into(),
    }
}

/// "ChatGPT Plus, seat 2": how the public page names a plan line. A label
/// or an account never appears there; locally the label follows.
fn plan_name(p: &ValuePage, plan: &value::PlanValue) -> String {
    let mut s = plan.name.clone();
    if let Some(n) = plan.seat {
        let _ = write!(s, ", seat {n}");
    }
    if !p.audience.is_public()
        && let Some(label) = &plan.label
    {
        let _ = write!(s, " ({label})");
    }
    s
}

/// A plan date from the config: "Dec 2026" on public pages, which never state
/// the day, and "2026-12-09 14:14" locally.
fn fmt_plan_when(p: &ValuePage, raw: &str) -> String {
    if !p.audience.is_public() {
        return raw.replace('T', " ");
    }
    let date = value::date_of(raw);
    fmt_month_year(date.get(..7).unwrap_or(date))
}

/// `fmt_plan_when` for the moment a plan ended. An end at midnight belongs to
/// the day before, so a plan that ran through 30 Nov ends in Nov, not Dec.
fn fmt_plan_end(p: &ValuePage, raw: &str) -> String {
    if p.audience.is_public()
        && let Some(day) = raw.strip_suffix("T00:00")
        && let Some(last) = chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d")
            .ok()
            .and_then(|d| d.pred_opt())
    {
        return fmt_plan_when(p, &last.to_string());
    }
    fmt_plan_when(p, raw)
}

/// When a plan ran: "Nov 2026 to May 2027", "in Nov 2026" when both ends read
/// the same, "from Nov 2026" or "until Nov 2026". `None` without dates.
fn plan_span(p: &ValuePage, from: Option<&str>, until: Option<&str>) -> Option<String> {
    let from = from.map(|a| fmt_plan_when(p, a));
    let until = until.map(|b| fmt_plan_end(p, b));
    match (from, until) {
        (Some(a), Some(b)) if a == b => Some(format!("in {a}")),
        (Some(a), Some(b)) => Some(format!("{a} to {b}")),
        (Some(a), None) => Some(format!("from {a}")),
        (None, Some(b)) => Some(format!("until {b}")),
        (None, None) => None,
    }
}

/// "Oct 2026" from "2026-10"; unchanged if it does not parse.
pub(super) fn fmt_month_year(raw: &str) -> String {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let mut parts = raw.split('-');
    if let (Some(y), Some(m), None) = (parts.next(), parts.next(), parts.next())
        && y.len() == 4
        && y.chars().all(|c| c.is_ascii_digit())
        && m.len() == 2
        && let Ok(m_num) = m.parse::<usize>()
        && let Some(mon) = MONTHS.get(m_num.wrapping_sub(1))
    {
        return format!("{mon} {y}");
    }
    raw.to_owned()
}

/// Replaces standalone YYYY-MM tokens in prose ("2026-10 to 2026-12" -> "Oct 2026 to Dec 2026").
pub(super) fn format_iso_months_in_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    let b = text.as_bytes();
    while i < b.len() {
        if i + 7 <= b.len()
            && b[i..i + 4].iter().all(|c| c.is_ascii_digit())
            && b[i + 4] == b'-'
            && b[i + 5..i + 7].iter().all(|c| c.is_ascii_digit())
            && (i == 0 || !b[i - 1].is_ascii_alphanumeric())
            && (i + 7 == b.len() || (!b[i + 7].is_ascii_alphanumeric() && b[i + 7] != b'-'))
        {
            let tok = &text[i..i + 7];
            let pretty = fmt_month_year(tok);
            if pretty != tok {
                out.push_str(&pretty);
                i += 7;
                continue;
            }
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Each plan line with its prices and dates, when a tool has more than one
/// or any line is dated or remote.
fn plans_note(p: &ValuePage, t: &ToolValue) -> String {
    let plans = &t.subscription.plans;
    let plain = |l: &value::PlanValue| l.from.is_none() && l.until.is_none() && !l.remote;
    if plans.len() < 2 && plans.iter().all(plain) {
        return String::new();
    }
    let public = p.audience.is_public();
    let paid_label = if public { "paid" } else { "you pay" };
    if public && plans.len() >= 2 {
        let mut list = String::from("<ul class=\"plan-list\">");
        let mut i = 0;
        while i < plans.len() {
            let l = &plans[i];
            let mut details = p.usd(l.monthly_usd);
            if l.paid_monthly_usd != l.monthly_usd {
                let _ = write!(details, " list, {paid_label} {}", p.usd(l.paid_monthly_usd));
            }
            // Merge contiguous local/remote spans of the exact same account and price
            // so moving one account to another machine reads as one plan.
            if let Some(next) = plans.get(i + 1)
                && l.name == next.name
                && l.seat == next.seat
                && l.account.is_some()
                && l.account == next.account
                && l.monthly_usd == next.monthly_usd
                && l.paid_monthly_usd == next.paid_monthly_usd
                && l.remote != next.remote
                && let (Some(a_until), Some(b_from)) = (&l.until, &next.from)
                && a_until == b_from
            {
                let first_where = if l.remote {
                    "on another machine"
                } else {
                    "on this machine"
                };
                let second_where = if next.remote {
                    "on another machine"
                } else {
                    "on this machine"
                };
                if let Some(span) = plan_span(p, l.from.as_deref(), Some(a_until)) {
                    let _ = write!(details, " &middot; {first_where} {span}");
                }
                let _ = write!(details, ", then {second_where}");
                if let Some(b_until) = &next.until {
                    let _ = write!(details, " until {}", fmt_plan_end(p, b_until));
                }
                details.push_str(" (price counted here; remote use not in this store)");
                let _ = write!(
                    list,
                    "<li><strong>{}</strong> &middot; {}</li>",
                    esc(&plan_name(p, l)),
                    details
                );
                i += 2;
                continue;
            }
            if let Some(span) = plan_span(p, l.from.as_deref(), l.until.as_deref()) {
                let _ = write!(details, " &middot; {span}");
            }
            if l.remote {
                details.push_str(" &middot; used on another machine (price counted here; use not in this store)");
            }
            let _ = write!(
                list,
                "<li><strong>{}</strong> &middot; {}</li>",
                esc(&plan_name(p, l)),
                details
            );
            i += 1;
        }
        list.push_str("</ul>");
        return list;
    }
    let lines: Vec<String> = plans
        .iter()
        .map(|l| {
            let mut s = format!("{}: {}", plan_name(p, l), p.usd(l.monthly_usd));
            if l.paid_monthly_usd != l.monthly_usd {
                let _ = write!(s, " list, {paid_label} {}", p.usd(l.paid_monthly_usd));
            }
            if let Some(span) = plan_span(p, l.from.as_deref(), l.until.as_deref()) {
                let _ = write!(s, ", {span}");
            }
            if l.remote {
                s.push_str(
                    ", used on another machine: its price counts here, its use is not in this store",
                );
            }
            s
        })
        .collect();
    format!("<p class=\"note\">Plans: {}.</p>", esc(&lines.join("; ")))
}

/// Seats pooled into a window and readings left out, for one tool.
fn seats_note(t: &ToolValue) -> String {
    let mut s = String::new();
    let seats = t
        .windows
        .iter()
        .filter(|w| w.pool.is_none())
        .map(|w| w.seats)
        .max()
        .unwrap_or(1);
    if seats > 1 {
        let _ = write!(
            s,
            " Readings come from {seats} seats; each seat's windows are measured on their own and their runs averaged together."
        );
    }
    let left: i64 = t.windows.iter().map(|w| w.unattributed_readings).sum();
    if left > 0 {
        let _ = write!(
            s,
            " {} older readings are left out: they name no account, and more than one was in use.",
            fmt_int(left)
        );
    }
    if s.is_empty() {
        s
    } else {
        format!("<p class=\"note\">{}</p>", s.trim_start())
    }
}

/// When a tool's price over the pace's days differs from its price now:
/// that price, and when its plans changed within those days, as the page
/// prints plan dates (so an end at midnight reads as the day before).
fn repriced(p: &ValuePage, t: &ToolValue) -> Option<(f64, Vec<String>)> {
    let r = &p.report;
    let pace = t.pace.as_ref()?;
    let then = pace.price_usd?;
    if (then - t.subscription.monthly_usd.unwrap_or(0.0)).abs() < 0.005 {
        return None;
    }
    if p.audience.is_public() {
        // The report has already placed each change on a month boundary;
        // only the month it names is printed.
        let shown = pace.changes.iter().map(|m| fmt_month_year(m)).collect();
        return Some((then, shown));
    }
    let since = value::days_before(&r.generated_at, pace.days);
    let within =
        |d: &str| since.as_deref().is_none_or(|s| d >= s) && d <= r.generated_at.as_str();
    let mut dates: Vec<(&str, String)> = t
        .subscription
        .plans
        .iter()
        .flat_map(|l| {
            let from = l.from.as_deref().map(|d| (d, fmt_plan_when(p, value::date_of(d))));
            let until = l.until.as_deref().map(|d| {
                let shown = if p.audience.is_public() {
                    fmt_plan_end(p, d)
                } else {
                    fmt_plan_when(p, value::date_of(d))
                };
                (d, shown)
            });
            [from, until]
        })
        .flatten()
        .filter(|(d, _)| within(d))
        .collect();
    dates.sort();
    let mut shown: Vec<String> = dates.into_iter().map(|d| d.1).collect();
    shown.dedup();
    Some((then, shown))
}

/// "5 hr", "weekly", "Fable pool, weekly".
fn window_name(w: &WindowEstimate) -> String {
    let base = if w.window == "weekly" {
        "weekly".to_string()
    } else {
        format!("{} hr", w.window_hours)
    };
    match &w.pool {
        Some(pool) => format!("{pool} pool, {base}"),
        None => base,
    }
}

/// `window_name`, led by the plan's name when the tool has windows of
/// several plans: "Google AI Ultra, weekly".
fn tier_window_name(t: &ToolValue, w: &WindowEstimate) -> String {
    if t.windows.iter().any(|x| x.plan != w.plan) {
        format!("{}, {}", w.plan, window_name(w))
    } else {
        window_name(w)
    }
}

/// "Weekly" for a caption that opens with the window's name.
pub(super) fn capitalised(s: &str) -> String {
    let mut c = s.chars();
    c.next()
        .map_or(String::new(), |f| f.to_uppercase().chain(c).collect())
}

fn self_href(p: &ValuePage) -> &'static str {
    if p.audience.is_public() {
        super::snapshot::VALUE_FILENAME
    } else {
        "/value"
    }
}

fn index_href(p: &ValuePage) -> &'static str {
    if p.audience.is_public() {
        "index.html"
    } else {
        "/"
    }
}

/// A finding, with a leading tool name set in the tool's hue.
fn finding(text: &str, tools: &[ToolValue]) -> String {
    for t in tools {
        if let Some(rest) = text.strip_prefix(t.tool.as_str())
            && rest.starts_with([' ', ':'])
        {
            return format!("<p>{}{}</p>", tool_name(&t.tool), esc(rest));
        }
    }
    format!("<p>{}</p>", esc(text))
}

fn value_hero(p: &ValuePage) -> String {
    let r = &p.report;
    let c = &r.combined;
    let list_price = c.pace_price_usd.unwrap_or(c.monthly_usd);
    let paid_price = c.pace_paid_usd.unwrap_or(c.paid_monthly_usd);
    let paid_mult_sub = c
        .pace_paid_multiple
        .filter(|m| c.pace_multiple.is_none_or(|lm| (m - lm).abs() >= 0.05))
        .map(|m| format!("{m:.1}&times; the amount paid"))
        .unwrap_or_else(|| "At list price".into());
    // The public page counts each plan in whole months, not by its days.
    let (weighted, lead) = if p.audience.is_public() {
        ("plans counted in whole months", "Plans counted in whole months")
    } else {
        ("weighted by days active", "Weighted by days active")
    };
    let price_sub = if (paid_price - list_price).abs() >= 0.005 {
        format!("{} paid, {weighted}", p.usd(Some(paid_price)))
    } else if c.pace_price_usd.is_some_and(|w| (w - c.monthly_usd).abs() >= 0.005) {
        format!("{lead} ({} now)", p.usd(Some(c.monthly_usd)))
    } else {
        "Combined monthly price".into()
    };
    format!(
        "<div class=\"hero\">\
        <div><small>API value relative to list price</small><b class=\"big\">{}</b><small>{paid_mult_sub}</small></div>\
        <div><small>Estimated monthly API cost</small><b>{}</b><small>At the last {} days' pace</small></div>\
        <div><small>Monthly list price &middot; {} plan{}</small><b>{}</b><small>{price_sub}</small></div>\
        </div>",
        fmt_x(c.pace_multiple),
        p.usd(c.pace_monthly_cost_usd),
        r.pace_days,
        c.plans,
        if c.plans == 1 { "" } else { "s" },
        p.usd(Some(list_price)),
    )
}

fn summary(p: &ValuePage) -> String {
    let r = &p.report;
    let mut s = String::new();
    // Live-limit and unplanned-account alerts stay on the local dashboard only;
    // the public GitHub Page stays strictly historical.
    if !p.audience.is_public() {
        let alerts: Vec<String> = value::tagged_findings(r)
            .into_iter()
            .filter(|(kind, _)| *kind == Finding::Now || *kind == Finding::Accounts)
            .map(|(_, f)| finding(&f, &r.tools))
            .collect();
        if !alerts.is_empty() {
            s.push_str("<div class=\"facts\">");
            for a in alerts {
                s.push_str(&a);
            }
            s.push_str("</div>");
        }
    }

    s.push_str(&value_hero(p));
    s.push_str(&super::value_svg::value_squares(p));
    if r.tools.iter().flat_map(|t| &t.windows).any(lower_bound) {
        s.push_str(LOWER_BOUND_NOTE);
    }

    let changed: Vec<String> = r
        .tools
        .iter()
        .filter_map(|t| {
            let (_, dates) = repriced(p, t)?;
            let now_list = p.usd(t.subscription.monthly_usd);
            let mut line = format!("{} currently {now_list}", display_tool(&t.tool));
            if !dates.is_empty() {
                let _ = write!(line, ", changed {}", dates.join(", "));
            }
            Some(line)
        })
        .collect();

    let public = p.audience.is_public();
    let mut table = String::new();
    let _ = write!(
        table,
        "<div class=\"summary-block\"><h3>Last {} days</h3><div class=\"table-wrap\" tabindex=\"0\" role=\"group\" aria-label=\"Summary by tool\"><table class=\"ledger summary-public\"><thead><tr>\
        <th scope=\"col\" class=\"c-tool\">Tool</th>\
        <th scope=\"col\" class=\"l c-plan\">Plan</th>\
        <th scope=\"col\" class=\"c-price\">{}</th>\
        <th scope=\"col\" class=\"c-paid\">You pay</th>\
        <th scope=\"col\" class=\"c-cost\">Est. cost/mo</th>\
        <th scope=\"col\" class=\"c-val\">Value</th>{}</tr></thead><tbody>",
        r.pace_days,
        if public { "List (28d)" } else { "Price" },
        if public {
            ""
        } else {
            "<th scope=\"col\">Full 5 hr</th><th scope=\"col\">Full week</th><th scope=\"col\">Days</th>"
        }
    );
    for t in &r.tools {
        let cell = |w: Option<&WindowEstimate>| match w {
            Some(w) => match (&w.per_window, &w.lower_bound) {
                (Some(c), _) => p.usd(c.estimated_cost_usd),
                (None, Some(b)) => format!("&ge; {}", p.usd(b.estimated_cost_usd)),
                (None, None) => NO_DATA.into(),
            },
            None => NO_DATA.into(),
        };
        let pace = t.pace.as_ref();
        let multiple = pace.and_then(|p| p.multiple);
        let mark = if repriced(p, t).is_some() {
            WEIGHTED_MARK
        } else {
            ""
        };
        let list_price = if public {
            pace.and_then(|x| x.price_usd)
                .or(t.subscription.monthly_usd)
        } else {
            t.subscription.monthly_usd
        };
        let paid_price = if public {
            pace.and_then(|x| x.paid_usd)
                .or(t.subscription.paid_monthly_usd)
        } else {
            t.subscription.paid_monthly_usd
        };
        let extra_cols = if public {
            String::new()
        } else {
            format!(
                "<td>{}</td><td>{}</td><td>{}</td>",
                cell(value::main_window(t, "session")),
                cell(value::main_window(t, "weekly")),
                pace.map_or(NO_DATA.into(), |p| format!("{:.0}", p.days))
            )
        };
        let _ = write!(
            table,
            "<tr><th scope=\"row\" class=\"c-tool\">{}</th><td class=\"l c-plan\">{}</td><td class=\"c-price\">{}{mark}</td><td class=\"c-paid\">{}</td><td class=\"c-cost\">{}</td><td class=\"c-val\">{}{mark}</td>{extra_cols}</tr>",
            if public {
                tool_display_span(&t.tool)
            } else {
                tool_name(&t.tool)
            },
            esc(&t.subscription.name),
            p.usd(list_price),
            p.usd(paid_price),
            p.usd(pace.and_then(|p| p.monthly_cost_usd)),
            fmt_x(multiple),
        );
    }
    let c = &r.combined;
    let total_list = if public {
        c.pace_price_usd.unwrap_or(c.monthly_usd)
    } else {
        c.monthly_usd
    };
    let total_paid = if public {
        c.pace_paid_usd.unwrap_or(c.paid_monthly_usd)
    } else {
        c.paid_monthly_usd
    };
    let total_mark = if !changed.is_empty() {
        WEIGHTED_MARK
    } else {
        ""
    };
    let _ = write!(
        table,
        "<tr class=\"total\"><th scope=\"row\" class=\"c-tool\">All plans</th><td class=\"l c-plan\">{} plan{}</td><td class=\"c-price\">{}{total_mark}</td><td class=\"c-paid\">{}</td><td class=\"c-cost\">{}</td><td class=\"c-val\">{}{total_mark}</td>{}</tr>",
        c.plans,
        if c.plans == 1 { "" } else { "s" },
        p.usd(Some(total_list)),
        p.usd(Some(total_paid)),
        p.usd(c.pace_monthly_cost_usd),
        fmt_x(c.pace_multiple),
        if public { "" } else { "<td></td><td></td><td></td>" }
    );
    table.push_str("</tbody></table></div></div>");
    s.push_str(&noted(table));
    if !changed.is_empty() {
        let _ = write!(
            s,
            "<p class=\"note\">{WEIGHTED_MARK} {}: {}; all plans currently {} list, {} paid.</p>",
            if public {
                format!(
                    "Averaged over the plans held in the last {} days, each counted in whole months",
                    r.pace_days
                )
            } else {
                format!("Weighted by the days each plan ran in the last {}", r.pace_days)
            },
            esc(&changed.join("; ")),
            p.usd(Some(c.monthly_usd)),
            p.usd(Some(c.paid_monthly_usd)),
        );
    }

    let pools = model_pools(p);
    if !pools.is_empty() {
        let _ = write!(s, "<details><summary>Model pools</summary>{pools}</details>");
    }
    let shares = session_shares(p, &r.tools);
    if !shares.is_empty() {
        let _ = write!(
            s,
            "<details><summary>Weekly and session limits</summary>{shares}</details>"
        );
    }
    s
}

/// Per-model quota pools with measured capacity, grouped by tool, tier and pool.
fn model_pools(p: &ValuePage) -> String {
    type PoolRow<'a> = (
        &'a str,
        usize,
        &'a str,
        &'a str,
        Option<&'a Capacity>,
        Option<&'a Capacity>,
    );
    let mut rows: Vec<PoolRow<'_>> = Vec::new();
    for t in &p.report.tools {
        let mut tier_idx = 0usize;
        for (i, w) in t.windows.iter().enumerate() {
            if i > 0 && w.pool.is_none() && w.window == "session" {
                tier_idx += 1;
            }
            let (Some(pool), Some(cap)) = (w.pool.as_deref(), w.per_window.as_ref()) else {
                continue;
            };
            let entry = match rows
                .iter_mut()
                .find(|r| r.0 == t.tool && r.1 == tier_idx && r.2 == w.plan && r.3 == pool)
            {
                Some(e) => e,
                None => {
                    rows.push((t.tool.as_str(), tier_idx, w.plan.as_str(), pool, None, None));
                    rows.last_mut().unwrap()
                }
            };
            if w.window == "weekly" {
                entry.5 = Some(cap);
            } else {
                entry.4 = Some(cap);
            }
        }
    }
    if rows.is_empty() {
        return String::new();
    }
    let mut table = String::from(
        "<div class=\"table-wrap\" tabindex=\"0\" role=\"group\" aria-label=\"Model pools table\"><table class=\"ledger\"><caption>Model pools</caption><thead><tr><th scope=\"col\">Tool</th><th scope=\"col\" class=\"l\">Plan</th><th scope=\"col\" class=\"l\">Pool</th><th scope=\"col\">Full 5 hr</th><th scope=\"col\">Full week</th></tr></thead><tbody>",
    );
    let cell = |cap: Option<&Capacity>| match cap {
        Some(c) => format!("<td>{}</td>", p.usd(c.estimated_cost_usd)),
        None => "<td></td>".into(),
    };
    for (tool, _, plan, pool, session, weekly) in rows {
        let _ = write!(
            table,
            "<tr><th scope=\"row\">{}</th><td class=\"l\">{}</td><td class=\"l\">{}</td>{}{}</tr>",
            if p.audience.is_public() {
                tool_display_span(tool)
            } else {
                tool_name(tool)
            },
            esc(plan),
            esc(pool),
            cell(session),
            cell(weekly),
        );
    }
    table.push_str("</tbody></table></div>");
    noted(table)
}

/// Weekly limit over session limit: how many full sessions one week holds.
fn session_shares(p: &ValuePage, tools: &[value::ToolValue]) -> String {
    let public = p.audience.is_public();
    let rows: Vec<_> = tools
        .iter()
        .flat_map(|t| {
            t.session_shares
                .iter()
                .filter(|s| s.windows > 0)
                .map(move |s| (t, s))
        })
        .collect();
    if rows.is_empty() {
        return String::new();
    }
    let mut s = String::from(
        "<div class=\"table-wrap\" tabindex=\"0\" role=\"group\" aria-label=\"Weekly and session limits table\"><table class=\"ledger\"><caption>Weekly limit / session limit</caption><thead><tr><th scope=\"col\">Tool</th><th scope=\"col\" class=\"l\">Limit</th><th scope=\"col\">Sessions a week</th><th scope=\"col\">One session uses</th><th scope=\"col\">Sessions measured</th></tr></thead><tbody>",
    );
    let mut pool_only = false;
    for (t, sh) in rows {
        let multi_plan = t.windows.iter().any(|w| w.plan != sh.plan);
        let base = match (&sh.session_pool, &sh.weekly_pool) {
            (Some(p), _) => format!("{p} pool"),
            (None, Some(w)) => {
                pool_only = true;
                format!("{w} weekly, {w} use only")
            }
            // Two plans of one tool would both read "Plan".
            (None, None) if multi_plan => sh.plan.clone(),
            (None, None) => "Plan".to_owned(),
        };
        let limit = if multi_plan && (sh.session_pool.is_some() || sh.weekly_pool.is_some()) {
            format!("{}, {base}", sh.plan)
        } else {
            base
        };
        let (ratio, share) = match sh.weekly_percent.filter(|v| *v > 0.0) {
            Some(v) => (
                format!("{:.1}", 100.0 / v),
                if public {
                    format!("{v:.0}% of the week")
                } else {
                    format!("{v:.0} % of the week")
                },
            ),
            None => (NO_DATA.into(), NO_DATA.into()),
        };
        let _ = write!(
            s,
            "<tr><th scope=\"row\">{}</th><td class=\"l\">{}</td><td>{ratio}</td><td>{share}</td><td>{}</td></tr>",
            if public {
                tool_display_span(&t.tool)
            } else {
                tool_name(&t.tool)
            },
            esc(&limit),
            sh.windows
        );
    }
    s.push_str("</tbody></table></div>");
    let mut s = noted(s);
    let _ = write!(
        s,
        "<p class=\"note\">Measured from session and weekly readings taken together, over 5-hour sessions that used at least {:.0}% of their limit. {}</p>",
        value::MIN_RISE_PERCENT,
        if pool_only {
            "A pool with only a weekly limit shares the plan's session limit with other models, so each session counts only the pool's share of its cost."
        } else {
            ""
        }
    );
    s
}

fn lower_bound(w: &WindowEstimate) -> bool {
    w.per_window.is_none() && w.lower_bound.is_some()
}

const LOWER_BOUND_NOTE: &str =
    "<p class=\"note\">&ge; marks the busiest observed window when none reached the limit.</p>";

fn runs_table(
    p: &ValuePage,
    t: &ToolValue,
    w: &WindowEstimate,
    labels: &[(String, String)],
) -> String {
    if w.runs.is_empty() {
        return String::new();
    }
    let mut s = format!(
        "<div class=\"table-wrap\" tabindex=\"0\" role=\"group\" aria-label=\"Window estimates table\"><table class=\"ledger quiet\"><caption>{} window</caption><thead><tr><th scope=\"col\">Start</th><th scope=\"col\" class=\"l\">End</th><th scope=\"col\">From</th><th scope=\"col\">To</th><th scope=\"col\">Tokens</th><th scope=\"col\">Est. cost</th><th scope=\"col\">Per full window</th></tr></thead><tbody>",
        esc(&capitalised(&tier_window_name(t, w)))
    );
    let pct_gap = if p.audience.is_public() { "" } else { " " };
    for (r, (start, end)) in w.runs.iter().zip(labels) {
        let Run {
            usage, per_window, ..
        } = r;
        let _ = write!(
            s,
            "<tr><th scope=\"row\">{}</th><td class=\"l\">{}</td><td>{:.0}{pct_gap}%</td><td>{:.0}{pct_gap}%</td><td>{}</td><td>{}</td><td>{}</td></tr>",
            esc(start),
            esc(end),
            r.from_percent,
            r.to_percent,
            fmt_tokens(token_total(usage)),
            p.usd(usage.estimated_cost_usd),
            p.usd(per_window.estimated_cost_usd)
        );
    }
    s.push_str("</tbody></table></div>");
    s
}

/// Side-by-side 2-column chart stage (monthly drift + model window value).
fn chart_stage(t: &ToolValue) -> String {
    let panels: Vec<_> = t
        .windows
        .iter()
        .filter(|w| w.pool.is_none())
        .map(|w| super::value_svg::WindowPanel {
            window: w,
            name: tier_window_name(t, w),
            sentence: value::drift_sentence(t, w),
        })
        .collect();
    let drift = super::value_svg::drift_chart(t, &panels);
    let models = super::value_svg::model_chart(t, &panels);
    if drift.is_empty() && models.is_empty() {
        return String::new();
    }
    let mut s = String::from("<div class=\"stage\">");
    if !drift.is_empty() {
        let _ = write!(s, "<div>{drift}</div>");
    }
    if !models.is_empty() {
        let _ = write!(s, "<div>{models}</div>");
    }
    s.push_str("</div>");
    s
}

fn credits_note(p: &ValuePage, t: &ToolValue) -> String {
    if !matches!(p.audience, Audience::Private) {
        return String::new();
    }
    let Some(c) = t.credits.as_ref().filter(|c| c.spent > 0.5) else {
        return String::new();
    };
    let value = c.credit_funded.estimated_cost_usd.filter(|v| *v > 0.0);
    format!(
        "<p class=\"note\">Credits: {} of {} spent, {} at a full window and {} on early resets, {} left.{}</p>",
        value::grouped(c.spent),
        value::grouped(c.added.max(c.spent)),
        value::grouped(c.spent_at_limit),
        value::grouped(c.spent_near_resets),
        value::grouped(c.last_balance),
        value.map_or(String::new(), |v| format!(
            " The use they paid for is worth est. {} at list prices, {:.1}¢ a credit.",
            p.usd(Some(v)),
            100.0 * v / c.spent
        )),
    )
}

/// How many months the mean cost is taken over: the complete ones with an
/// estimated cost, or every month with one when none is complete.
fn averaged(t: &ToolValue, complete: bool) -> usize {
    t.months
        .iter()
        .filter(|m| m.complete == complete || !complete)
        .filter(|m| m.usage.estimated_cost_usd.is_some())
        .count()
}

/// "Mean, 1 complete month", "Mean, 4 complete months", or partial fallback.
/// `listed` is how many complete months the table shows: when some of them
/// have no estimated cost and are left out of the mean, the label says so.
fn mean_label(complete: usize, seen: usize, listed: usize) -> String {
    let left_out = complete < listed;
    let complete = complete as i64;
    if complete > 0 {
        format!(
            "Mean, {} complete month{}{}",
            fmt_int(complete),
            if complete == 1 { "" } else { "s" },
            if left_out { " with a cost" } else { "" }
        )
    } else {
        let n = seen as i64;
        format!(
            "Mean, {} partial month{}",
            fmt_int(n),
            if n == 1 { "" } else { "s" }
        )
    }
}

fn months_table(p: &ValuePage, t: &ToolValue, shared_scale: f64) -> String {
    if t.months.is_empty() {
        return "<p class=\"empty\">No requests recorded for this tool.</p>".into();
    }
    let public = p.audience.is_public();
    let credits = t
        .months
        .iter()
        .any(|m| m.credit_funded_cost_usd.is_some_and(|c| c > 0.0));
    let priced = t
        .months
        .iter()
        .any(|m| m.price_usd != t.subscription.monthly_usd || m.paid_usd != m.price_usd);
    let mut s = format!(
        "<div class=\"history-block\"><h3>Monthly history</h3>\
        <div class=\"table-wrap\" tabindex=\"0\" role=\"group\" aria-label=\"Monthly history table\"><table class=\"ledger history-table\"><thead><tr>\
        <th scope=\"col\" class=\"c-mo\">Month</th>\
        {}<th scope=\"col\" class=\"c-tok\">Tokens</th>\
        <th scope=\"col\" class=\"c-cost\">API cost</th>{}{}\
        <th scope=\"col\" class=\"c-val\">Value</th>\
        <th scope=\"col\" class=\"l c-bar\">Multiple of list</th>\
        <th scope=\"col\" class=\"c-pace\">Month pace</th></tr></thead><tbody>",
        // A partial month's day count dates the first request, so public pages
        // only mark the month as partial.
        if public {
            ""
        } else {
            "<th scope=\"col\" class=\"c-days\">Days</th>"
        },
        if credits {
            "<th scope=\"col\" class=\"c-cred\">Credits</th>"
        } else {
            ""
        },
        if priced {
            "<th scope=\"col\" class=\"c-list\">List</th><th scope=\"col\" class=\"c-paid\">Paid</th>"
        } else {
            ""
        }
    );
    let price_cells = |m: Option<&MonthValue>| match (priced, m) {
        (false, _) => String::new(),
        (true, Some(m)) => format!(
            "<td class=\"c-list\">{}</td><td class=\"c-paid\">{}</td>",
            p.usd(m.price_usd),
            p.usd(m.paid_usd)
        ),
        (true, None) => "<td class=\"c-list\"></td><td class=\"c-paid\"></td>".into(),
    };
    let credit_cell = |m: Option<&MonthValue>| {
        if !credits {
            return String::new();
        }
        match m
            .and_then(|m| m.credit_funded_cost_usd)
            .filter(|c| *c > 0.0)
        {
            Some(c) => format!("<td class=\"c-cred\">{}</td>", p.usd(Some(c))),
            None => "<td class=\"c-cred\"></td>".into(),
        }
    };
    for (i, m) in t.months.iter().enumerate() {
        let u = &m.usage;
        let bar_html = match m.multiple {
            Some(v) if v > 0.0 && shared_scale > 0.0 => {
                let pct = (v / shared_scale * 100.0).clamp(2.0, 100.0);
                format!(
                    "<div class=\"rail tiny\"><i data-tool=\"{}\" style=\"width:{pct:.1}%\"></i></div>",
                    esc(&t.tool)
                )
            }
            _ => String::new(),
        };
        let mobile_pace = if !m.complete && m.projected_cost_usd.is_some() {
            format!(
                "<span class=\"m-pace\">pace {}</span>",
                p.usd(m.projected_cost_usd)
            )
        } else {
            String::new()
        };
        let days_cell = if public {
            String::new()
        } else {
            format!("<td class=\"c-days\">{:.0}</td>", m.days_covered)
        };
        let month_label = if public {
            fmt_month_year(&m.month)
        } else {
            m.month.clone()
        };
        let _ = write!(
            s,
            "<tr><th scope=\"row\" class=\"c-mo\">{}{}{mobile_pace}</th>{days_cell}<td class=\"c-tok\">{}</td><td class=\"c-cost\">{}{}</td>{}{}<td class=\"c-val\">{}</td><td class=\"bar c-bar\">{bar_html}</td><td class=\"c-pace\">{}</td></tr>",
            esc(&month_label),
            if m.complete { "" } else { " (partial)" },
            fmt_tokens(token_total(u)),
            p.usd(u.estimated_cost_usd),
            if u.unpriced_requests > 0 { "<sup class=\"fn-mark\">&dagger;</sup>" } else { "" },
            credit_cell(Some(m)),
            price_cells(Some(m)),
            fmt_x(m.multiple),
            if m.complete || (public && i == 0) {
                "&mdash;".into()
            } else {
                p.usd(m.projected_cost_usd)
            }
        );
    }
    s.push_str("</tbody>");
    if let (Some(c), Some(x)) = (t.mean_monthly_cost_usd, t.mean_multiple)
        && t.months.len() > 1
    {
        let _ = write!(
            s,
            "<tfoot><tr class=\"total\"><th scope=\"row\" class=\"c-mo\">{}</th>{}<td class=\"c-tok\"></td><td class=\"c-cost\">{}</td>{}{}<td class=\"c-val\">{}</td><td class=\"c-bar\"></td><td class=\"c-pace\"></td></tr></tfoot>",
            mean_label(
                averaged(t, true),
                averaged(t, false),
                t.months.iter().filter(|m| m.complete).count()
            ),
            if public { "" } else { "<td class=\"c-days\"></td>" },
            p.usd(Some(c)),
            credit_cell(None),
            price_cells(None),
            fmt_x(Some(x))
        );
    }
    s.push_str("</table></div>");
    let mut foot = format!("Bars share a {shared_scale:.0}&times; scale. ");
    foot.push_str(if public {
        "A month is the whole calendar weeks that fall mostly inside it: four or five weeks. A partial month has only some of them: the first month starts part-way through, and the current month holds its full weeks so far. The current month's pace projects its cost to the end of the month; the first month has no projection."
    } else {
        "Partial months show the projected cost at the observed pace."
    });
    if t.months.iter().any(|m| m.usage.unpriced_requests > 0) {
        foot.push_str(" <sup class=\"fn-mark\">&dagger;</sup> leaves out models with no price.");
    }
    if credits {
        foot.push_str(" The multiple excludes credit purchases.");
    }
    let _ = write!(s, "<p class=\"note\">{foot}</p></div>");
    s
}

/// "$325 list · $200 paid per month. Requests 2026-10-13 to 2026-12-16; ..."
fn source_note(p: &ValuePage, t: &ToolValue) -> String {
    if p.audience.is_public() {
        return format!(
            "<strong>{}</strong> &middot; {}",
            esc(&t.subscription.name),
            price(t, p)
        );
    }
    let logged: i64 = t
        .windows
        .iter()
        .filter(|w| w.pool.is_none())
        .map(|w| w.readings - w.live_readings)
        .sum();
    let live: i64 = t.windows.iter().map(|w| w.live_readings).sum();
    let logged = match t.tool.as_str() {
        "codex" => format!("{} logged readings", fmt_int(logged)),
        "claude-code" => format!("{} refusals logged", fmt_int(logged)),
        _ => "nothing logged".into(),
    };
    let span = match (&t.first_request, &t.last_request) {
        (Some(a), Some(b)) => format!(
            " Requests {} to {};",
            esc(value::date_of(a)),
            esc(value::date_of(b))
        ),
        _ => String::new(),
    };
    format!(
        "<strong>{}</strong> &middot; {}.{span} {logged}, {} live readings.",
        esc(&t.subscription.name),
        price(t, p),
        fmt_int(live)
    )
}

fn capacity_chips(p: &ValuePage, t: &ToolValue) -> String {
    let mut chips = String::new();
    for (label, key) in [("5 hr", "session"), ("Weekly", "weekly")] {
        if let Some(w) = value::main_window(t, key) {
            let val = match (&w.per_window, &w.lower_bound) {
                (Some(c), _) => Some(p.usd(c.estimated_cost_usd)),
                (None, Some(b)) => Some(format!("&ge; {}", p.usd(b.estimated_cost_usd))),
                (None, None) => None,
            };
            if let Some(v) = val {
                let _ = write!(chips, "<span class=\"chip\">{label} <b>{v}</b></span>");
            }
        }
    }
    if chips.is_empty() {
        chips
    } else {
        format!("<div class=\"chips\">{chips}</div>")
    }
}

fn tool_section(p: &ValuePage, i: usize, t: &ToolValue, shared_scale: f64) -> String {
    let id = format!("value-{}", t.tool);
    let mut s = format!(
        "<section id=\"{}\" data-tool=\"{}\" aria-labelledby=\"{}-title\">\
        <div class=\"flex tool-head\"><h2 id=\"{}-title\" class=\"accent\">{}</h2>{}</div>",
        esc(&id),
        esc(&t.tool),
        esc(&id),
        esc(&id),
        esc(display_tool(&t.tool)),
        capacity_chips(p, t)
    );
    let _ = write!(s, "<p class=\"note\">{}</p>", source_note(p, t));
    s.push_str(&plans_note(p, t));
    s.push_str(&seats_note(t));
    let stage = chart_stage(t);
    if stage.is_empty() && !t.months.is_empty() {
        s.push_str("<p class=\"note\">No full plan window reached its limit yet, so window capacity drift is not charted.</p>");
        // A chapter with only a table still opens with a chart.
        let bars = super::value_svg::multiple_bars(t);
        if !bars.is_empty() {
            let _ = write!(s, "<div class=\"stage\">{bars}</div>");
        }
    } else {
        s.push_str(&stage);
    }
    s.push_str(&credits_note(p, t));
    s.push_str(&noted(months_table(p, t, shared_scale)));

    let runs: String = t
        .windows
        .iter()
        .enumerate()
        .map(|(j, w)| {
            runs_table(
                p,
                t,
                w,
                p.run_labels
                    .get(i)
                    .and_then(|t| t.get(j))
                    .map_or(&[][..], |v| v.as_slice()),
            )
        })
        .collect();
    if !runs.is_empty() {
        let _ = write!(
            s,
            "<details><summary>Runs averaged, largest rise first</summary>{}</details>",
            noted(runs)
        );
    }
    s.push_str("</section>\n");
    s
}

/// How the figures are made. Always rendered, so its fixed words reach the
/// snapshot's template vocabulary.
fn coverage(p: &ValuePage) -> String {
    let mut s = String::from("<div class=\"notes coverage\">");
    let _ = write!(
        s,
        "<p><strong>Window estimates</strong>A reset or a gap ends a run of rising readings. Each run stops at its first 100% reading, scales to a full window, and averages the {} largest rises of at least {:.0}%.</p>",
        p.report.runs_averaged, p.report.min_rise_percent
    );
    if p.audience.is_public() {
        s.push_str("<p><strong>Reading coverage</strong>Codex logs a reading with every request. Claude Code logs refusals and Antigravity has no request log; recorded limit samples supply the missing history.</p>");
    } else {
        s.push_str("<p><strong>Reading coverage</strong>Codex logs a reading with every request. Claude Code logs only refusals and Antigravity logs nothing, so their figures come from live readings taken by <code>usage-habit-report limits record</code>.</p>");
    }
    s.push_str("<p><strong>Price changes</strong>Drift also prices every month at one reference model's rates, to separate a change in work from a change in prices. Means skip partial months; credit purchases do not count toward plan value.</p>");
    s.push_str("</div>");
    s
}

pub fn render(p: &ValuePage) -> String {
    let mut s = super::html::head(
        "Subscription value",
        "Subscription value compared against estimated API list cost, window capacity drift, and monthly history.",
        &p.audience,
    );
    s.push_str(&masthead(index_href(p), self_href(p), true, &p.audience));

    s.push_str("<main>\n<div class=\"flex title-block\"><div><h1>Subscription value</h1>");
    let provenance = if p.facts.requests == 0 {
        "The store is empty.".to_string()
    } else {
        format!(
            "{} sessions and {} requests.",
            fmt_int(p.facts.sessions),
            fmt_int(p.facts.requests),
        )
    };
    let _ = writeln!(s, "<p class=\"provenance\">{provenance}</p></div>");
    let _ = writeln!(
        s,
        "<div class=\"meta-right\">{} days ending {}{}</div></div>",
        p.report.pace_days,
        esc(&p.now_label),
        if p.tz_label.is_empty() {
            String::new()
        } else {
            format!(", {}", esc(&p.tz_label))
        }
    );

    if p.facts.requests == 0 {
        s.push_str(&section(
            "value",
            "What each plan buys",
            "Est. cost prices each request at API list rates.",
            "<p class=\"empty\">No usage recorded yet. Run <code>usage-habit-report scan</code> to read your logs.</p>",
        ));
    } else {
        let _ = write!(
            s,
            "<section id=\"value\" class=\"hero-section\" aria-label=\"Subscription value summary\">{}</section>\n",
            summary(p)
        );
    }

    // Common monthly multiple scale across all tools so bars compare directly.
    let max_mult = p
        .report
        .tools
        .iter()
        .flat_map(|t| t.months.iter().filter_map(|m| m.multiple))
        .fold(0.0, f64::max);
    let shared_scale = ((max_mult / 10.0).ceil() * 10.0).max(40.0);

    for (i, t) in p.report.tools.iter().enumerate() {
        s.push_str(&tool_section(p, i, t, shared_scale));
    }
    s.push_str(&section(
        "value-coverage",
        "Coverage and method",
        "",
        &coverage(p),
    ));
    s.push_str("</main>\n<footer>\n<p>");
    if p.audience.is_public() {
        let _ = write!(
            s,
            "De-identified export with nothing finer than monthly and per-window averages, in whole weeks to {}. History: all time; pace: last {} days. Costs are estimates at API list prices, rounded to the nearest dollar{}. Each figure is rounded on its own, so a total can sit a dollar off its parts.",
            esc(&p.now_label),
            p.report.pace_days,
            match &p.rates_fetched_at {
                Some(t) => format!(", rates fetched {}", esc(t)),
                None => String::new(),
            },
        );
    } else {
        let _ = write!(
            s,
            "Estimates at LiteLLM list prices{}. Plan prices from <code>[subscriptions]</code> in config.toml or the defaults. Data loaded in {:.0} ms.",
            match &p.rates_fetched_at {
                Some(t) => format!(", rates fetched {}", esc(t)),
                None => String::new(),
            },
            p.load_ms
        );
    }
    // Theme choice only; every chart and tab on this page works without it.
    s.push_str("</p>\n</footer>\n<script>\n");
    s.push_str(super::html::JS);
    s.push_str("</script>\n</body>\n</html>\n");
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::value::{Combined, Latest, SessionShare, Subscription};

    fn page(tools: Vec<ToolValue>, audience: Audience) -> ValuePage {
        ValuePage {
            audience,
            now_label: "Wed 18 Nov 2026, 20:00".into(),
            tz_label: "UTC-05:00".into(),
            facts: StoreFacts {
                sessions: 10,
                requests: 100,
                first_ts_ms: None,
                last_ts_ms: None,
            },
            report: ValueReport {
                generated_at: "2026-11-19T01:00:00Z".into(),
                min_rise_percent: 20.0,
                runs_averaged: 10,
                tools,
                pace_days: 28,
                combined: Combined {
                    plans: 1,
                    monthly_usd: 200.0,
                    paid_monthly_usd: 0.0,
                    pace_plans: 1,
                    pace_price_usd: Some(200.0),
                    pace_paid_usd: Some(0.0),
                    pace_monthly_cost_usd: Some(500.0),
                    pace_multiple: Some(2.5),
                    pace_paid_multiple: None,
                },
            },
            run_labels: vec![],
            rates_fetched_at: None,
            load_ms: 1.0,
        }
    }

    fn cap(cost: f64) -> Capacity {
        Capacity {
            tokens: 1_000_000.0,
            estimated_cost_usd: Some(cost),
            ..Default::default()
        }
    }

    #[test]
    fn pools_render_as_a_ledger_without_facts_prose_and_empty_shares_drop() {
        let pool_win = |plan: &str, pool: &str, window: &str, cost: Option<f64>| WindowEstimate {
            plan: plan.into(),
            pool: Some(pool.into()),
            window: window.into(),
            window_hours: if window == "weekly" { 168 } else { 5 },
            per_window: cost.map(cap),
            ..Default::default()
        };
        let ag = ToolValue {
            tool: "antigravity".into(),
            subscription: Subscription {
                name: "Tier <Plus> + Pro".into(),
                monthly_usd: Some(219.99),
                paid_monthly_usd: Some(19.99),
                plans: vec![],
            },
            windows: vec![
                WindowEstimate {
                    plan: "Tier <Plus>".into(),
                    window: "session".into(),
                    window_hours: 5,
                    ..Default::default()
                },
                pool_win("Tier <Plus>", "Pool <A>", "session", Some(204.0)),
                pool_win("Tier <Plus>", "Pool <A>", "weekly", Some(718.0)),
                pool_win("Pro", "Argon", "weekly", Some(14.0)),
            ],
            session_shares: vec![
                SessionShare {
                    plan: "Pro".into(),
                    session_pool: Some("Gemini".into()),
                    weekly_pool: Some("Gemini".into()),
                    windows: 0,
                    weekly_percent: None,
                },
                SessionShare {
                    plan: "Tier <Plus>".into(),
                    session_pool: Some("Pool <A>".into()),
                    weekly_pool: Some("Pool <A>".into()),
                    windows: 4,
                    weekly_percent: Some(10.0),
                },
            ],
            ..Default::default()
        };
        let p = page(vec![ag], Audience::Private);
        let html = summary(&p);

        // No live/account alerts -> no `.facts` prose block.
        assert!(!html.contains("<div class=\"facts\">"), "{html}");
        // Model pools ledger groups session + weekly per (tool, plan, pool) and escapes HTML.
        assert!(html.contains("<caption>Model pools</caption>"), "{html}");
        assert!(
            html.contains("<td class=\"l\">Tier &lt;Plus&gt;</td><td class=\"l\">Pool &lt;A&gt;</td><td>$204.00</td><td>$718.00</td>"),
            "{html}"
        );
        // Weekly-only pool leaves Full 5 hr empty (not `*`) without triggering false "Not enough data".
        assert!(
            html.contains(
                "<td class=\"l\">Pro</td><td class=\"l\">Argon</td><td></td><td>$14.00</td>"
            ),
            "{html}"
        );
        // Zero-window session share is omitted; multi-plan pool share carries its plan prefix.
        assert!(!html.contains("Gemini pool"), "{html}");
        assert!(
            html.contains("<td class=\"l\">Tier &lt;Plus&gt;, Pool &lt;A&gt; pool</td>"),
            "{html}"
        );

        // With a live exhausted alert, `.facts` appears locally but stays off the public page.
        let mut alert_ag = p.report.tools[0].clone();
        alert_ag.windows[0].live_readings = 2;
        alert_ag.windows[0].latest = Some(Latest {
            at: "2026-11-19T00:00:00Z".into(),
            used_percent: 100.0,
            resets_at: Some("2026-11-19T05:00:00Z".into()),
            live: true,
        });
        let alert_html = summary(&page(vec![alert_ag.clone()], Audience::Private));
        assert!(alert_html.contains("<div class=\"facts\">"), "{alert_html}");
        assert!(alert_html.contains("100 % used"), "{alert_html}");
        assert!(!alert_html.contains("per 5-hour window"), "{alert_html}");

        let public_html = summary(&page(
            vec![alert_ag],
            Audience::Public { windows: vec![] },
        ));
        assert!(
            !public_html.contains("<div class=\"facts\">"),
            "live alerts stay off public value page: {public_html}"
        );
    }

    #[test]
    fn same_name_tiers_render_separate_model_pool_rows() {
        let pool_win = |plan: &str, window: &str, cost: f64| WindowEstimate {
            plan: plan.into(),
            pool: Some("Gemini".into()),
            window: window.into(),
            window_hours: if window == "weekly" { 168 } else { 5 },
            per_window: Some(cap(cost)),
            ..Default::default()
        };
        let tier_win = |plan: &str, window: &str| WindowEstimate {
            plan: plan.into(),
            window: window.into(),
            window_hours: if window == "weekly" { 168 } else { 5 },
            ..Default::default()
        };
        let ag = ToolValue {
            tool: "antigravity".into(),
            windows: vec![
                tier_win("Google AI", "session"),
                tier_win("Google AI", "weekly"),
                pool_win("Google AI", "session", 10.0),
                tier_win("Google AI", "session"),
                tier_win("Google AI", "weekly"),
                pool_win("Google AI", "weekly", 30.0),
            ],
            ..Default::default()
        };
        let html = summary(&page(vec![ag], Audience::Private));
        assert!(
            html.contains(
                "<td class=\"l\">Google AI</td><td class=\"l\">Gemini</td><td>$10.00</td><td></td>"
            ),
            "{html}"
        );
        assert!(
            html.contains(
                "<td class=\"l\">Google AI</td><td class=\"l\">Gemini</td><td></td><td>$30.00</td>"
            ),
            "{html}"
        );
    }

    /// A month's per-window figure from one or two full windows is close to
    /// the cost of a single stretch of hours, so the public page leaves the
    /// month out; the local page keeps it.
    #[test]
    fn public_drift_needs_three_full_windows_in_a_month() {
        let point = |month: &str, runs: i64| crate::value::DriftPoint {
            month: month.into(),
            runs,
            per_window: Default::default(),
            main_model: None,
            main_model_share: None,
        };
        let t = ToolValue {
            tool: "codex".into(),
            windows: vec![WindowEstimate {
                drift: vec![point("2026-10", 1), point("2026-11", 2), point("2026-12", 3)],
                ..Default::default()
            }],
            ..Default::default()
        };
        let mut p = page(vec![t], Audience::Public { windows: vec![] });
        assert_eq!(p.report.tools[0].windows[0].drift.len(), 3);
        p.drop_habit_detail("20 Dec 2026".into());
        let left: Vec<&str> = p.report.tools[0].windows[0]
            .drift
            .iter()
            .map(|d| d.month.as_str())
            .collect();
        assert_eq!(left, ["2026-12"]);
    }

    #[test]
    fn a_tiny_weighted_price_draws_a_bounded_stack() {
        let t = ToolValue {
            tool: "codex".into(),
            pace: Some(crate::value::Pace {
                days: 28.0,
                monthly_cost_usd: Some(500.0),
                multiple: Some(5000.0),
                price_usd: Some(0.1),
                paid_usd: Some(0.1),
                plans: 1,
                changes: vec![],
            }),
            ..Default::default()
        };
        let svg = super::super::value_svg::value_squares(&page(vec![t.clone()], Audience::Private));
        assert!(svg.matches("<rect").count() <= 60, "{svg}");
        assert!(!svg.contains("=\"-"), "{svg}");
        assert!(svg.contains("5000.0x the price, 60 drawn"), "{svg}");
        // The public page rounds $6.04 to $6; blocks and cap follow 60.4x.
        let mut t = t.clone();
        t.pace = Some(crate::value::Pace {
            monthly_cost_usd: Some(6.04),
            multiple: Some(60.4),
            ..t.pace.unwrap()
        });
        let mut p = page(vec![t], Audience::Private);
        p.round_costs();
        let svg = super::super::value_svg::value_squares(&p);
        assert!(svg.contains("60.4x the price, 60 drawn"), "{svg}");
    }

    #[test]
    fn public_plan_list_merges_only_contiguous_local_remote_spans() {
        let span = |from: Option<&str>, until: Option<&str>, remote: bool| value::PlanValue {
            name: "Google AI Pro".into(),
            monthly_usd: Some(20.0),
            paid_monthly_usd: Some(20.0),
            seat: None,
            account: Some("aaaa1111bbbb".into()),
            label: None,
            from: from.map(str::to_owned),
            until: until.map(str::to_owned),
            remote,
            active: remote,
        };
        let render_note = |plans: Vec<value::PlanValue>| {
            let t = ToolValue {
                tool: "antigravity".into(),
                subscription: value::Subscription {
                    name: "Google AI Pro".into(),
                    monthly_usd: Some(20.0),
                    paid_monthly_usd: Some(20.0),
                    plans,
                },
                ..Default::default()
            };
            let p = page(vec![t.clone()], Audience::Public { windows: vec![] });
            plans_note(&p, &t)
        };
        let contiguous = render_note(vec![
            span(None, Some("2026-11-10T00:00"), false),
            span(Some("2026-11-10T00:00"), None, true),
        ]);
        assert_eq!(contiguous.matches("<li>").count(), 1, "{contiguous}");
        assert!(contiguous.contains("on this machine until Nov 2026, then on another machine"));
        let bounded = render_note(vec![
            span(Some("2026-11-02T00:00"), Some("2026-11-10T00:00"), false),
            span(Some("2026-11-10T00:00"), Some("2027-05-12T00:00"), true),
        ]);
        assert!(
            bounded.contains(
                "on this machine in Nov 2026, then on another machine until May 2027 (price"
            ),
            "{bounded}"
        );

        let gapped = render_note(vec![
            span(None, Some("2026-11-10T09:00"), false),
            span(Some("2026-11-10T17:00"), None, true),
        ]);
        assert_eq!(gapped.matches("<li>").count(), 2, "{gapped}");
        assert!(!gapped.contains("then on another machine"), "{gapped}");
        assert!(gapped.contains("&middot; until Nov 2026"), "{gapped}");
        assert!(gapped.contains("&middot; from Nov 2026"), "{gapped}");
    }

    #[test]
    fn plan_dates_are_months_in_public_and_exact_locally() {
        let public = page(vec![], Audience::Public { windows: vec![] });
        let private = page(vec![], Audience::Private);
        let span = |p: &ValuePage, a: &str, b: &str| {
            let given = |s: &str| (!s.is_empty()).then(|| s.to_owned());
            plan_span(p, given(a).as_deref(), given(b).as_deref())
        };
        for (from, until, words) in [
            ("2026-11-10T00:00", "2027-05-12T00:00", "Nov 2026 to May 2027"),
            ("2026-11-10T00:00", "2026-11-20T09:30", "in Nov 2026"),
            // A plan through 30 Nov is stored as ending at midnight on 1 Dec.
            ("2026-11-01T00:00", "2026-12-01T00:00", "in Nov 2026"),
            ("2026-11-16T00:00", "", "from Nov 2026"),
            ("", "2026-11-10T09:00", "until Nov 2026"),
            ("", "2027-01-01T00:00", "until Dec 2026"),
        ] {
            assert_eq!(span(&public, from, until).as_deref(), Some(words));
        }
        assert_eq!(span(&public, "", ""), None);
        assert_eq!(
            span(&private, "2026-11-10T00:00", "2026-12-01T00:00").as_deref(),
            Some("2026-11-10 00:00 to 2026-12-01 00:00")
        );
    }

    #[test]
    fn plan_changes_name_each_month_once_in_public() {
        let plan = |from: Option<&str>, until: Option<&str>| value::PlanValue {
            name: "P1".into(),
            monthly_usd: Some(100.0),
            paid_monthly_usd: Some(100.0),
            seat: None,
            account: None,
            label: None,
            from: from.map(str::to_owned),
            until: until.map(str::to_owned),
            remote: false,
            active: until.is_none(),
        };
        let t = ToolValue {
            tool: "codex".into(),
            subscription: Subscription {
                name: "P1".into(),
                monthly_usd: Some(200.0),
                paid_monthly_usd: Some(200.0),
                plans: vec![
                    plan(None, Some("2026-11-05T00:00")),
                    plan(Some("2026-11-09T00:00"), None),
                ],
            },
            pace: Some(crate::value::Pace {
                days: 28.0,
                monthly_cost_usd: Some(500.0),
                multiple: Some(3.0),
                price_usd: Some(150.0),
                paid_usd: Some(150.0),
                plans: 1,
                changes: vec!["2026-11".into()],
            }),
            ..Default::default()
        };
        let public = summary(&page(vec![t.clone()], Audience::Public { windows: vec![] }));
        assert!(public.contains(", changed Nov 2026; all plans"), "{public}");
        let private = summary(&page(vec![t], Audience::Private));
        assert!(
            private.contains(", changed 2026-11-05, 2026-11-09; all plans"),
            "{private}"
        );
    }

    #[test]
    fn public_history_marks_partial_months_without_a_day_count() {
        let month = |month: &str, complete: bool, days: f64, pace: Option<f64>| MonthValue {
            month: month.into(),
            complete,
            usage: crate::query::Tokens {
                estimated_cost_usd: Some(1900.0),
                ..Default::default()
            },
            multiple: Some(19.0),
            price_usd: Some(100.0),
            paid_usd: Some(100.0),
            days_covered: days,
            projected_cost_usd: pace,
            credit_funded_cost_usd: None,
        };
        let t = ToolValue {
            tool: "codex".into(),
            months: vec![
                month("2026-10", false, 19.0, Some(3100.0)),
                month("2026-11", true, 30.0, None),
                month("2026-12", false, 23.0, Some(2561.0)),
            ],
            mean_monthly_cost_usd: Some(1900.0),
            mean_multiple: Some(19.0),
            complete_months: 1,
            ..Default::default()
        };
        let columns = |html: &str| -> Vec<usize> {
            html.split("<tr")
                .skip(1)
                .map(|row| row.matches("<th ").count() + row.matches("<td").count())
                .collect()
        };

        let mut p = page(vec![t.clone()], Audience::Public { windows: vec![] });
        p.drop_habit_detail("23 Dec 2026".into());
        let public = months_table(&p, &p.report.tools[0], 40.0);
        for gone in ["Days", "c-days", ">19<", ">30<", ">23<", "$3,100"] {
            assert!(!public.contains(gone), "{gone}: {public}");
        }
        assert!(public.contains("Oct 2026 (partial)</th>"), "{public}");
        assert!(public.contains("Nov 2026</th>"), "{public}");
        assert!(public.contains("Dec 2026 (partial)<span class=\"m-pace\">pace $2,561"));
        assert!(public.contains("A partial month has only some of them"));
        assert!(public.contains("the first month has no projection"));

        let private = months_table(&page(vec![t.clone()], Audience::Private), &t, 40.0);
        assert!(private.contains("<td class=\"c-days\">19</td>"), "{private}");
        assert!(private.contains("$3,100.00"), "{private}");

        // Header, body and mean rows keep the same number of cells.
        assert_eq!(columns(&public), [8; 5], "{public}");
        assert_eq!(columns(&private), [9; 5], "{private}");
    }
}
