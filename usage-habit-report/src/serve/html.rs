//! HTML for the dashboard, built from strings. The CSS and JS are embedded so
//! the page is one self-contained document with no outside requests, which
//! is also what the public snapshot needs.
//!
//! Panels call [`section`] for their frame and supply a body; see
//! docs/design.md for the layout, tokens, and section ids.

use super::data::{
    Heatmap, ModelMatrix, Projects, SessionLine, SessionLists, Spend, StoreFacts, TOOLS, Totals,
    WEEKDAYS, Window,
};
use crate::agents::AgentsReport;
use crate::query::Tokens;
use std::fmt::Write;

pub const CSS: &str = include_str!("../../assets/dashboard.css");
/// Styles of the private activity map; public pages never carry them.
pub const ACTIVITY_CSS: &str = include_str!("../../assets/activity.css");
/// Applies a stored light or dark choice before the first paint.
const THEME_JS: &str = "try{var t=localStorage.getItem('usage-theme');if(t==='light'||t==='dark')document.documentElement.setAttribute('data-theme',t)}catch(e){}";
/// Scroll and sort enhancements shared by every page.
pub const JS: &str = include_str!("../../assets/dashboard.js");
/// Readout and keyboard movement for the private activity map.
pub const ACTIVITY_JS: &str = include_str!("../../assets/activity.js");

/// Public pages link to generated files and explicitly public repositories.
#[derive(Debug, Clone, Default)]
pub enum Audience {
    #[default]
    Private,
    Public {
        windows: Vec<Window>,
    },
}

impl Audience {
    pub fn is_public(&self) -> bool {
        matches!(self, Self::Public { .. })
    }

    pub(super) fn usd(&self, cost: Option<f64>, unpriced: i64) -> String {
        if self.is_public() {
            match cost {
                Some(c) => format!(
                    "{}{}",
                    fmt_usd_whole(c),
                    if unpriced > 0 { "*" } else { "" }
                ),
                None => "-".into(),
            }
        } else {
            fmt_usd(cost, unpriced)
        }
    }
}

/// Everything the page shows, already computed; no database here.
#[derive(Debug, Clone)]
pub struct Page {
    pub audience: Audience,
    pub window: Window,
    pub tool: Option<&'static str>,
    /// "Tue 20 Oct 2026, 00:56"
    pub now_label: String,
    /// "UTC-04:00"
    pub tz_label: String,
    /// "28 May 2026"
    pub first_label: Option<String>,
    pub facts: StoreFacts,
    /// Weekday-by-hour activity. `None` on public pages: the snapshot holds
    /// nothing finer than a week (see `privacy::habit_check`).
    pub heatmap: Option<Heatmap>,
    pub totals: Totals,
    pub models: ModelMatrix,
    pub agents: AgentsReport,
    /// Subagent share of tokens per month, over all history.
    pub agent_months: Vec<crate::agents::MonthShare>,
    pub projects: Projects,
    pub sessions: SessionLists,
    pub spend: Spend,
    pub spend_totals: super::data::SpendTotals,
    /// The last twelve whole weeks, whatever the window: the headline
    /// sparkline, and the cost chart of the one-week window.
    pub spend_context: Spend,
    /// API value over plan list price at the last 28 days' pace. Set on the
    /// four-week window only, where the pace and the window cover the same days.
    pub multiple: Option<f64>,
    pub limit_bands: Vec<crate::value::LimitBands>,
    /// Shown in the footer when a rates file names its fetch time.
    pub rates_fetched_at: Option<String>,
    /// How long the data took to load, for the footer.
    pub load_ms: f64,
}

pub fn esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

/// 1234567 as "1,234,567".
pub fn fmt_int(n: i64) -> String {
    let digits = n.unsigned_abs().to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    if n < 0 {
        out.insert(0, '-');
    }
    out
}

/// "$12.34", with a trailing "*" when some requests had no price, or "-".
pub fn fmt_usd(cost: Option<f64>, unpriced: i64) -> String {
    match cost {
        Some(c) if unpriced > 0 => format!("${c:.2}*"),
        Some(c) => format!("${c:.2}"),
        None => "-".into(),
    }
}

/// Whole dollars with comma grouping: "$11,930", "-$12".
pub(super) fn fmt_usd_whole(c: f64) -> String {
    let n = c.round() as i64;
    if n < 0 {
        format!("-${}", fmt_int(n.abs()))
    } else {
        format!("${}", fmt_int(n))
    }
}

/// Compact token count for visual bars: "10.6B", "624M", "42K", "850".
pub(super) fn fmt_compact_tokens(n: i64) -> String {
    let v = n as f64;
    if v >= 1e9 {
        format!("{:.1}B", v / 1e9)
    } else if v >= 1e6 {
        format!("{:.0}M", v / 1e6)
    } else if v >= 1e3 {
        format!("{:.0}K", v / 1e3)
    } else {
        fmt_int(n)
    }
}

/// Clean human display name for a known tool harness.
pub(super) fn display_tool(tool: &str) -> &str {
    match tool {
        "claude-code" => "Claude Code",
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        other => other,
    }
}

/// Round an axis interval up to a clean human step of a power of ten.
pub(super) fn nice_step(peak: f64, intervals: usize) -> f64 {
    if peak <= 0.0 || intervals == 0 {
        return 1.0;
    }
    let raw = peak / intervals as f64;
    let mag = 10f64.powf(raw.log10().floor());
    let norm = raw / mag;
    let mult = if norm <= 1.0 {
        1.0
    } else if norm <= 1.5 {
        1.5
    } else if norm <= 2.0 {
        2.0
    } else if norm <= 2.5 {
        2.5
    } else if norm <= 3.0 {
        3.0
    } else if norm <= 4.0 {
        4.0
    } else if norm <= 5.0 {
        5.0
    } else if norm <= 6.0 {
        6.0
    } else if norm <= 8.0 {
        8.0
    } else {
        10.0
    };
    (mult * mag).max(1.0)
}

/// Document head shared by both pages. Public pages open dark, to match the
/// site that links to them; private pages follow the system setting. A stored
/// choice from the theme button wins on either.
pub(super) fn head(title: &str, description: &str, audience: &Audience) -> String {
    let public = audience.is_public();
    let mut s = String::with_capacity(48 * 1024);
    let _ = write!(
        s,
        "<!doctype html>\n<html lang=\"en\"{}>\n<head>\n<meta charset=\"utf-8\">\n",
        if public { " data-theme=\"dark\"" } else { "" }
    );
    s.push_str("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n");
    let _ = writeln!(
        s,
        "<meta name=\"color-scheme\" content=\"{}\">",
        if public { "dark light" } else { "light dark" }
    );
    s.push_str("<meta name=\"referrer\" content=\"no-referrer\">\n");
    let _ = writeln!(s, "<meta name=\"description\" content=\"{}\">", esc(description));
    let _ = write!(s, "<title>{}</title>\n<script>{THEME_JS}</script>\n<style>\n", esc(title));
    s.push_str(CSS);
    if !public {
        s.push_str(ACTIVITY_CSS);
    }
    s.push_str("</style>\n</head>\n<body>\n");
    s
}

/// Shared masthead across Usage habits and Subscription value. The public
/// snapshot links back to the site's Projects page, one folder up.
pub(super) fn masthead(
    usage_href: &str,
    value_href: &str,
    on_value: bool,
    audience: &Audience,
) -> String {
    let brand_svg = "<svg viewBox=\"0 0 40 28\" aria-hidden=\"true\">\
        <rect x=\"0\" y=\"19\" width=\"5\" height=\"8\" rx=\"1.5\" opacity=\".35\"/>\
        <rect x=\"7\" y=\"11\" width=\"5\" height=\"16\" rx=\"1.5\" opacity=\".55\"/>\
        <rect x=\"14\" y=\"3\" width=\"5\" height=\"24\" rx=\"1.5\"/>\
        <rect x=\"21\" y=\"13\" width=\"5\" height=\"14\" rx=\"1.5\" opacity=\".7\"/>\
        <rect x=\"28\" y=\"6\" width=\"5\" height=\"21\" rx=\"1.5\" opacity=\".85\"/>\
        <rect x=\"35\" y=\"17\" width=\"5\" height=\"10\" rx=\"1.5\" opacity=\".35\"/>\
        </svg>";
    let usage_cur = if on_value { "" } else { " aria-current=\"page\"" };
    let value_cur = if on_value { " aria-current=\"page\"" } else { "" };
    let back = if audience.is_public() {
        "<a class=\"back\" href=\"../\">Back to Projects</a>"
    } else {
        ""
    };
    format!(
        "<header class=\"flex mast\"><div class=\"brand\">{brand_svg}<span>AI usage report</span>{back}</div>\
        <nav aria-label=\"Page\"><div class=\"seg\">\
        <a href=\"{usage_href}\"{usage_cur}>Usage habits</a>\
        <a href=\"{value_href}\"{value_cur}>Subscription value</a>\
        </div><button type=\"button\" class=\"theme-btn\" data-theme-toggle hidden>Light theme</button></nav></header>\n"
    )
}

/// The frame every panel shares: a section with an id, a title, and a body.
/// `note` is one short sentence under the title (the window, a coverage
/// caveat) or empty.
pub fn section(id: &str, title: &str, note: &str, body: &str) -> String {
    let mut s = String::new();
    let _ = write!(
        s,
        "<section id=\"{}\" aria-labelledby=\"{}-title\">",
        esc(id),
        esc(id)
    );
    let _ = write!(s, "<h2 id=\"{}-title\">{}</h2>", esc(id), esc(title));
    if !note.is_empty() {
        let _ = write!(s, "<p class=\"note\">{note}</p>");
    }
    s.push_str(body);
    s.push_str("</section>\n");
    s
}

fn href(p: &Page, window: Window, tool: Option<&str>) -> String {
    if let Audience::Public { windows } = &p.audience {
        return super::snapshot::filename(window, tool, windows.len() == 1);
    }
    match tool {
        Some(t) => format!("?window={}&amp;tool={}", window.key(), esc(t)),
        None => format!("?window={}", window.key()),
    }
}

fn controls(p: &Page) -> String {
    let mut s = String::from("<nav class=\"controls\" aria-label=\"Window and tool\">");
    s.push_str("<div class=\"group\"><span class=\"group-name\">Window</span><div class=\"seg\">");
    let windows = match &p.audience {
        Audience::Private => &Window::ALL[..],
        Audience::Public { windows } => windows.as_slice(),
    };
    for &w in windows {
        let current = if w == p.window {
            " aria-current=\"page\""
        } else {
            ""
        };
        let label = match w {
            Window::All => "All time",
            _ => w.label(),
        };
        let _ = write!(
            s,
            "<a href=\"{}\"{current}>{label}</a>",
            href(p, w, p.tool)
        );
    }
    s.push_str("</div></div><div class=\"group\"><span class=\"group-name\">Tool</span><div class=\"seg\">");
    let current = if p.tool.is_none() {
        " aria-current=\"page\""
    } else {
        ""
    };
    let _ = write!(
        s,
        "<a href=\"{}\"{current}>All</a>",
        href(p, p.window, None)
    );
    for t in TOOLS {
        let current = if p.tool == Some(t) {
            " aria-current=\"page\""
        } else {
            ""
        };
        let _ = write!(
            s,
            "<a class=\"tool\" data-tool=\"{t}\" href=\"{}\"{current}>{}</a>",
            href(p, p.window, Some(t)),
            display_tool(t)
        );
    }
    s.push_str("</div></div></nav>");
    s
}

/// "last 4 weeks": the window as the headline labels say it.
fn window_span(w: Window) -> &'static str {
    match w {
        Window::OneWeek => "last week",
        Window::FourWeeks => "last 4 weeks",
        Window::TwelveWeeks => "last 12 weeks",
        Window::All => "all time",
    }
}

/// The cost series beside the headline figure: one point a week for the last
/// twelve weeks with the window's own weeks drawn strong, or one point a
/// month for all time. Never finer than a week.
fn cost_sparkline(p: &Page) -> String {
    let (series, own, what): (&Spend, usize, &str) = match p.window {
        Window::All => (&p.spend, usize::MAX, "month"),
        Window::OneWeek => (&p.spend_context, 1, "week"),
        Window::FourWeeks => (&p.spend_context, 4, "week"),
        Window::TwelveWeeks => (&p.spend_context, 12, "week"),
    };
    let first = series.periods.len().saturating_sub(STACK_MAX_PERIODS);
    let pts: Vec<(&str, f64)> = series.periods[first..]
        .iter()
        .map(|per| {
            (
                per.label.as_str(),
                per.cells.iter().map(|c| c.0.unwrap_or(0.0)).sum::<f64>(),
            )
        })
        .collect();
    let peak = pts.iter().map(|p| p.1).fold(0.0, f64::max);
    if pts.len() < 2 || peak <= 0.0 {
        return String::new();
    }
    let (w, h, pad) = (208.0, 52.0, 5.0);
    let x = |i: usize| pad + i as f64 * (w - 2.0 * pad) / (pts.len() - 1) as f64;
    let y = |v: f64| h - pad - (h - 2.0 * pad) * v / peak;
    let line = |from: usize| -> String {
        (from..pts.len())
            .map(|i| format!("{:.1},{:.1}", x(i), y(pts[i].1)))
            .collect::<Vec<_>>()
            .join(" ")
    };
    let own_from = pts.len().saturating_sub(own);
    let desc = pts
        .iter()
        .map(|(label, v)| format!("{label} {}", fmt_usd_whole(*v)))
        .collect::<Vec<_>>()
        .join("; ");
    let mut g = String::new();
    if own_from > 0 {
        let _ = write!(g, "<polyline class=\"sp-rest\" points=\"{}\"/>", line(0));
    }
    if own_from + 1 < pts.len() {
        let _ = write!(
            g,
            "<polygon class=\"sp-area\" points=\"{:.1},{:.1} {} {:.1},{:.1}\"/><polyline class=\"sp-own\" points=\"{}\"/>",
            x(own_from),
            h - pad,
            line(own_from),
            x(pts.len() - 1),
            h - pad,
            line(own_from)
        );
    }
    let last = pts.len() - 1;
    let _ = write!(
        g,
        "<circle class=\"sp-dot\" cx=\"{:.1}\" cy=\"{:.1}\" r=\"3.5\"/>",
        x(last),
        y(pts[last].1)
    );
    let caption = match p.window {
        Window::All => format!("By month since {}", pts[0].0),
        Window::TwelveWeeks => "By week".to_string(),
        Window::OneWeek => "By week, last 12 weeks; the dot is this week".to_string(),
        _ => "By week, last 12 weeks; the heavy line is this window".to_string(),
    };
    let tool = p
        .tool
        .map(|t| format!(" data-tool=\"{t}\""))
        .unwrap_or_default();
    format!(
        "<figure class=\"spark\"{tool}><svg viewBox=\"0 0 {w:.0} {h:.0}\" role=\"img\" aria-labelledby=\"spark-title spark-desc\">\
        <title id=\"spark-title\">Estimated API cost by {what}</title><desc id=\"spark-desc\">{}</desc>{g}</svg>\
        <figcaption>{caption}</figcaption></figure>",
        esc(&desc)
    )
}

/// Headline strip: what the window's usage would cost at API prices with its
/// weekly or monthly trace, the request count, and on the four-week window
/// the subscription multiple. Then the cost split by tool.
fn hero_metrics(p: &Page) -> String {
    let t = &p.totals;
    if t.total.requests == 0 {
        return String::new();
    }
    let span = window_span(p.window);
    let cost = p
        .audience
        .usd(t.total.estimated_cost_usd, t.total.unpriced_requests);
    let value_href = if p.audience.is_public() {
        super::snapshot::VALUE_FILENAME
    } else {
        "/value"
    };
    let mut s = format!(
        "<div class=\"metrics\">\
        <div class=\"m-cost\"><div><small>Estimated API cost, {span}</small><b>{cost}</b>\
        <small>What this usage would cost at API prices.</small></div>{}</div>\
        <div><small>Requests, {span}</small><b>{}</b><small>Model calls, subagents included.</small></div>",
        cost_sparkline(p),
        fmt_int(t.total.requests)
    );
    if let Some(m) = p.multiple {
        let _ = write!(
            s,
            "<div><small>Subscription multiple, last 28 days</small><b><a href=\"{value_href}\">{m:.1}&times;</a></b>\
            <small>API cost of this usage over the plans' list price.</small></div>"
        );
    }
    s.push_str("</div>");
    if p.tool.is_none() && t.by_tool.len() > 1 {
        let use_cost = t
            .by_tool
            .iter()
            .any(|r| r.tokens.estimated_cost_usd.is_some_and(|c| c > 0.0));
        let mut alt_parts = Vec::new();
        let mut rail = String::new();
        let mut legend = String::new();
        for row in &t.by_tool {
            let weight = if use_cost {
                row.tokens.estimated_cost_usd.unwrap_or(0.0).max(0.0)
            } else {
                row.tokens.requests.max(0) as f64
            };
            if weight > 0.0 {
                let _ = write!(
                    rail,
                    "<i data-tool=\"{}\" style=\"flex:{weight:.2}\"></i>",
                    esc(&row.tool)
                );
            }
            let val = p
                .audience
                .usd(row.tokens.estimated_cost_usd, row.tokens.unpriced_requests);
            alt_parts.push(format!("{} {val}", display_tool(&row.tool)));
            let _ = write!(
                legend,
                "<span data-tool=\"{}\"><i class=\"dot\"></i>{}<b>{val}</b></span>",
                esc(&row.tool),
                esc(display_tool(&row.tool))
            );
        }
        if !rail.is_empty() {
            let _ = write!(
                s,
                "<div class=\"rail\" role=\"img\" aria-label=\"Estimated API cost by tool: {0}\" title=\"{0}\">{rail}</div><div class=\"tools\">{legend}</div>",
                esc(&alt_parts.join(", "))
            );
        }
    }
    if t.total.unpriced_requests > 0 {
        let _ = write!(
            s,
            "<p class=\"note hero-foot\">* Excludes {} requests whose model has no price.</p>",
            fmt_int(t.total.unpriced_requests)
        );
    }
    s
}

fn tool_legend(tools: &[String]) -> String {
    if tools.len() <= 1 {
        return String::new();
    }
    let mut s = String::from("<div class=\"tools\">");
    for t in tools {
        let _ = write!(
            s,
            "<span data-tool=\"{}\"><i class=\"dot\"></i>{}</span>",
            esc(t),
            esc(display_tool(t))
        );
    }
    s.push_str("</div>");
    s
}

fn window_sentence(p: &Page) -> String {
    // Public pages carry a date only, so there is no clock to give a zone for.
    let zone = if p.tz_label.is_empty() {
        String::new()
    } else {
        format!(", local time {}", esc(&p.tz_label))
    };
    match p.window {
        Window::All => format!("All time to {}{zone}.", esc(&p.now_label)),
        w => format!("{} to {}{zone}.", capitalise(w.label()), esc(&p.now_label)),
    }
}

fn capitalise(s: &str) -> String {
    let mut c = s.chars();
    c.next()
        .map_or(String::new(), |f| f.to_uppercase().chain(c).collect())
}

fn cell_readout(p: &Page, h: &Heatmap, day: usize, hour: usize, c: &super::data::Cell) -> String {
    let span = format!(
        "{} {:02}:00 to {:02}:00",
        WEEKDAYS[day],
        hour,
        (hour + 1) % 24
    );
    if c.requests == 0 {
        return format!("{span}: no requests");
    }
    format!(
        "{span}: {} tokens in {} requests, est. {}; {} tokens a week",
        fmt_int(c.tokens),
        fmt_int(c.requests),
        p.audience.usd(c.cost_usd, c.unpriced),
        fmt_compact_tokens(h.per_week(c).round() as i64)
    )
}

fn busiest_hour_sentence(h: &Heatmap) -> String {
    if h.is_empty() {
        return String::new();
    }
    let mut best_h = 0usize;
    let mut best_v = 0i64;
    for hour in 0..24 {
        let sum: i64 = (0..7).map(|d| h.cells[d][hour].tokens).sum();
        if sum > best_v {
            best_v = sum;
            best_h = hour;
        }
    }
    if best_v == 0 {
        return String::new();
    }
    format!(
        " The busiest hour was <strong>{:02}:00 to {:02}:00</strong>.",
        best_h,
        (best_h + 1) % 24
    )
}

/// The private weekday-by-hour map. Colour runs continuously from the wash to
/// the tool's hue with the square root of tokens per week, on a scale shared
/// by all four windows, so a quiet window looks quiet. The legend states the
/// scale with numbers.
fn activity(p: &Page, h: &Heatmap) -> String {
    let ramp = match p.tool {
        Some(t) => format!(" data-tool=\"{t}\" style=\"--ramp: var(--{t})\""),
        None => String::new(),
    };
    let mut body = String::new();
    if h.is_empty() {
        body.push_str("<p class=\"empty\">No requests in this window.");
        if p.facts.requests == 0 {
            body.push_str(" Run <code>usage-habit-report scan</code> to read your logs.");
        } else {
            body.push_str(" Widen the window or clear the tool filter.");
        }
        body.push_str("</p>");
        return body;
    }

    let hour_totals: [i64; 24] = std::array::from_fn(|hr| (0..7).map(|d| h.cells[d][hr].tokens).sum());
    let day_totals: [i64; 7] = std::array::from_fn(|d| h.cells[d].iter().map(|c| c.tokens).sum());
    let max_hour = hour_totals.iter().copied().max().unwrap_or(1).max(1);
    let max_day = day_totals.iter().copied().max().unwrap_or(1).max(1);
    let weekly = |tokens: i64| fmt_compact_tokens((tokens as f64 / h.weeks.max(1e-9)).round() as i64);

    let mut peak_cell = (0usize, 0usize);
    let mut peak_tokens = -1i64;
    for (d, row) in h.cells.iter().enumerate() {
        for (hr, c) in row.iter().enumerate() {
            if c.tokens > peak_tokens {
                peak_tokens = c.tokens;
                peak_cell = (d, hr);
            }
        }
    }

    let _ = write!(
        body,
        "<div class=\"activity\"{ramp}><div class=\"map-wrap\"><table id=\"map\" class=\"map\" aria-label=\"Tokens by weekday and hour\"><colgroup><col class=\"col-day\"><col span=\"24\"><col class=\"col-total\"></colgroup><thead><tr class=\"hour-bars\"><th scope=\"col\" class=\"corner\"></th>"
    );
    for (hour, &tot) in hour_totals.iter().enumerate() {
        let pct = (tot as f64 * 100.0 / max_hour as f64).clamp(0.0, 100.0);
        let cls = if tot == 0 { " class=\"zero\"" } else { "" };
        let _ = write!(
            body,
            "<th scope=\"col\" class=\"hour-bar\" title=\"{hour:02}:00 &middot; {} tokens a week\"><span class=\"hbar\"><i{cls} style=\"height:{pct:.1}%\"></i></span></th>",
            weekly(tot)
        );
    }
    body.push_str("<th scope=\"col\" class=\"corner\"></th></tr><tr class=\"hour-ticks\"><th scope=\"col\" class=\"corner\"><span class=\"sr\">Weekday</span></th>");
    for hour in 0..24 {
        let major = if hour % 3 == 0 { " data-major=\"\"" } else { "" };
        let mobile = if matches!(hour, 0 | 6 | 12 | 18 | 23) {
            " data-mobile-tick=\"\""
        } else {
            ""
        };
        let _ = write!(
            body,
            "<th scope=\"col\" class=\"h\"{major}{mobile}>{hour:02}</th>",
        );
    }
    body.push_str("<th scope=\"col\" class=\"h-total\">Total</th></tr></thead><tbody>");
    for (d, row) in h.cells.iter().enumerate() {
        let _ = write!(body, "<tr><th scope=\"row\">{}</th>", WEEKDAYS[d]);
        for (hour, c) in row.iter().enumerate() {
            let text = esc(&cell_readout(p, h, d, hour, c));
            let v = h.intensity(c);
            let fill = if v > 0.0 {
                // At least a visible tint for any cell with requests.
                format!(
                    " style=\"background:color-mix(in oklab,var(--bar) {:.1}%,var(--wash))\"",
                    (v * 100.0).max(6.0)
                )
            } else {
                String::new()
            };
            let _ = write!(
                body,
                "<td class=\"c\"{fill} tabindex=\"0\" aria-label=\"{text}\" data-readout=\"{text}\" title=\"{text}\"></td>",
            );
        }
        let d_tot = day_totals[d];
        let d_pct = (d_tot as f64 * 100.0 / max_day as f64).clamp(0.0, 100.0);
        let d_cls = if d_tot == 0 { " class=\"zero\"" } else { "" };
        let _ = write!(
            body,
            "<td class=\"day-bar\" title=\"{} &middot; {} tokens a week\"><span class=\"dbar\"><i{d_cls} style=\"width:{d_pct:.1}%\"></i></span></td></tr>",
            WEEKDAYS[d],
            weekly(d_tot)
        );
    }
    body.push_str("</tbody></table></div>");
    let idle_text = if peak_tokens > 0 {
        format!(
            "Peak slot · {}",
            cell_readout(
                p,
                h,
                peak_cell.0,
                peak_cell.1,
                &h.cells[peak_cell.0][peak_cell.1],
            )
        )
    } else {
        "Hover or focus a cell for its figures.".to_string()
    };
    let idle = esc(&idle_text);
    let _ = write!(
        body,
        "<div class=\"row map-foot\"><p id=\"readout\" class=\"readout\" aria-live=\"polite\" data-idle=\"{idle}\">{idle}</p>\
        <div class=\"scale\"><span class=\"scale-name\">Tokens per week in one slot, square-root scale</span>\
        <span class=\"ramp\" aria-hidden=\"true\"></span><span class=\"ticks\">"
    );
    for k in 0..=4 {
        let _ = write!(
            body,
            "<span>{}</span>",
            fmt_compact_tokens(h.value_at(k as f64 / 4.0).round() as i64)
        );
    }
    body.push_str("</span></div></div></div>");
    body
}

fn tokens_cells(p: &Page, t: &Tokens) -> String {
    format!(
        "<td>{}</td><td>{}</td><td>{}</td><td>{}</td><td>{}</td><td>{}</td>",
        fmt_int(t.requests),
        fmt_int(t.input_tokens),
        fmt_int(t.cache_read_input_tokens),
        fmt_int(t.cache_creation_input_tokens),
        fmt_int(t.output_tokens),
        p.audience.usd(t.estimated_cost_usd, t.unpriced_requests)
    )
}

fn totals(p: &Page) -> String {
    let t = &p.totals;
    if t.total.requests == 0 {
        return String::from("<p class=\"empty\">Nothing to add up in this window.</p>");
    }
    let mut body = String::from(
        "<div class=\"table-wrap\" tabindex=\"0\" role=\"group\" aria-label=\"Token totals table\"><table class=\"ledger\"><thead><tr><th scope=\"col\">Tool</th><th scope=\"col\">Requests</th><th scope=\"col\">Uncached input</th><th scope=\"col\">Cache read</th><th scope=\"col\">Cache write</th><th scope=\"col\">Output</th><th scope=\"col\">Est. cost</th></tr></thead><tbody>",
    );
    for row in &t.by_tool {
        let _ = write!(
            body,
            "<tr><th scope=\"row\"><a class=\"tool\" data-tool=\"{0}\" href=\"{1}\">{0}</a></th>{2}</tr>",
            esc(&row.tool),
            href(p, p.window, Some(&row.tool)),
            tokens_cells(p, &row.tokens)
        );
    }
    let _ = write!(
        body,
        "<tr class=\"total\"><th scope=\"row\">Total</th>{}</tr>",
        tokens_cells(p, &t.total)
    );
    body.push_str("</tbody></table></div>");
    if t.total.unpriced_requests > 0 {
        let _ = write!(
            body,
            "<p class=\"note\">* leaves out {} requests whose model has no price.</p>",
            fmt_int(t.total.unpriced_requests)
        );
    }
    body
}

/// "4 weeks to Tue 20 Oct 2026, 00:56" or "All time to ...".
fn window_phrase(p: &Page) -> String {
    match p.window {
        Window::All => format!("All time to {}", esc(&p.now_label)),
        w => format!("{} to {}", w.label(), esc(&p.now_label)),
    }
}

/// " --since 4w" or "" for all time.
fn since_flag(p: &Page) -> String {
    p.window
        .since_arg()
        .map(|a| format!(" --since {a}"))
        .unwrap_or_default()
}

fn tool_name(t: &str) -> String {
    format!("<span class=\"tool\" data-tool=\"{0}\">{0}</span>", esc(t))
}

fn tool_label(p: &Page, t: &str) -> String {
    if p.audience.is_public() {
        format!(
            "<span class=\"tool\" data-tool=\"{}\">{}</span>",
            esc(t),
            esc(display_tool(t))
        )
    } else {
        tool_name(t)
    }
}

/// "a", "a and b", "a, b and c".
fn and_list(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

/// The window and scope every secondary panel's note opens with, plus a
/// sentence naming the tools that have no requests in the window.
fn scope(p: &Page) -> String {
    let mut s = window_phrase(p);
    if let Some(t) = p.tool {
        let _ = write!(s, ", {} only", tool_name(t));
    }
    s.push('.');
    if p.tool.is_none() && p.totals.total.requests > 0 {
        let missing: Vec<String> = TOOLS
            .iter()
            .filter(|t| !p.totals.by_tool.iter().any(|r| r.tool == **t))
            .map(|t| tool_name(t))
            .collect();
        if !missing.is_empty() {
            let _ = write!(
                s,
                " No {} requests in this window, so {} not covered.",
                and_list(&missing),
                if missing.len() == 1 {
                    "it is"
                } else {
                    "they are"
                }
            );
        }
    }
    s
}

/// Empty state for a panel with nothing in the window.
fn nothing_here(p: &Page) -> String {
    if p.facts.requests == 0 {
        "<p class=\"empty\">No usage recorded yet. Run <code>usage-habit-report scan</code> to read your logs.</p>".into()
    } else {
        "<p class=\"empty\">No requests in this window. Widen the window or clear the tool filter.</p>".into()
    }
}

/// "45s", "12m 05s", "3h 07m": the same form `query session` prints.
pub fn fmt_elapsed(secs: i64) -> String {
    let (h, m, s) = (secs / 3600, secs / 60 % 60, secs % 60);
    if h > 0 {
        format!("{h}h {m:02}m")
    } else if m > 0 {
        format!("{m}m {s:02}s")
    } else {
        format!("{s}s")
    }
}

fn fmt_pct(x: Option<f64>) -> String {
    x.map_or("-".into(), |v| format!("{:.1} %", v * 100.0))
}

/// A stepped bar: `on` filled units of `of`, unfilled ones drawn as insets
/// when `track` is set. `tool` gives the bar that tool's hue.
pub(crate) fn units(on: usize, of: usize, track: bool, tool: Option<&str>) -> String {
    let mut s = String::from("<span class=\"units\"");
    if let Some(t) = tool {
        let _ = write!(s, " data-tool=\"{}\"", esc(t));
    }
    s.push_str(" aria-hidden=\"true\">");
    for i in 0..of {
        if i < on {
            s.push_str("<i></i>");
        } else if track {
            s.push_str("<i class=\"off\"></i>");
        }
    }
    s.push_str("</span>");
    s
}

/// Units out of 20 for a share, rounded, at least one for any non-zero share.
fn share_units(x: f64) -> usize {
    let n = (x * 20.0).round() as usize;
    if x > 0.0 { n.clamp(1, 20) } else { 0 }
}

fn models_panel(p: &Page) -> String {
    let m = &p.models;
    if m.total == 0 {
        return nothing_here(p);
    }
    if m.labelled() == 0 {
        return if p.audience.is_public() {
            "<p class=\"empty\">No request in this window has a task label yet.</p>".into()
        } else {
            "<p class=\"empty\">No labels yet. Run <code>usage-habit-report rebuild</code> to classify existing sessions.</p>".into()
        };
    }
    let order = m.kind_order();
    let mut body = super::mix::render(m);
    body.push_str("<details class=\"model-counts\"><summary>Exact request counts by task kind</summary><div class=\"table-wrap\" tabindex=\"0\" role=\"region\" aria-label=\"Exact request counts by task kind\"><table class=\"ledger matrix\"><thead><tr><th scope=\"col\">Model</th>");
    for &k in &order {
        let _ = write!(body, "<th scope=\"col\">{}</th>", esc(&m.kinds[k]));
    }
    body.push_str("<th scope=\"col\">Total</th></tr></thead><tbody>");
    for r in &m.rows {
        let name = match (&r.model, r.models) {
            (_, n) if n > 1 => format!("{n} other models"),
            (Some(model), _) => esc(model),
            (None, _) => "<span class=\"untitled\">unknown model</span>".into(),
        };
        let _ = write!(body, "<tr><th scope=\"row\">{name}</th>");
        for &k in &order {
            let n = r.counts[k];
            let figure = if n == 0 {
                "<span class=\"zero\">0</span>".to_string()
            } else {
                fmt_int(n)
            };
            let _ = write!(
                body,
                "<td title=\"{} requests, {}\">{figure}</td>",
                fmt_int(n),
                esc(&m.kinds[k]),
            );
        }
        let _ = write!(body, "<td>{}</td></tr>", fmt_int(r.total));
    }
    body.push_str("<tr class=\"total\"><th scope=\"row\">Total</th>");
    for &k in &order {
        let _ = write!(body, "<td>{}</td>", fmt_int(m.col_totals[k]));
    }
    let _ = write!(
        body,
        "<td>{}</td></tr></tbody></table></div></details>",
        fmt_int(m.total)
    );
    body
}

/// Whole percent without interior space for KPI tiles and bars ("64%", "<1%").
fn whole_pct_compact(x: Option<f64>) -> String {
    match x {
        None => "-".into(),
        Some(v) if v > 0.0 && v < 0.005 => "&lt;1%".into(),
        Some(v) => format!("{:.0}%", v * 100.0),
    }
}

/// How much of the work went to subagent threads: full-width proportional bars
/// per tool for the window, or per month over all history, behind a pure-CSS
/// radio toggle.
fn agents_panel(p: &Page) -> String {
    let a = &p.agents;
    let bar_row = |label: String, share: Option<f64>, tool: Option<&str>, sessions: Option<String>| {
        let pct = share.unwrap_or(0.0).clamp(0.0, 1.0) * 100.0;
        let pct_str = whole_pct_compact(share);
        let fill_attr = match tool {
            Some(t) => format!(" data-tool=\"{}\"", esc(t)),
            None => String::new(),
        };
        let fill = if pct > 0.0 {
            format!("<i{fill_attr} style=\"width:{pct:.1}%\"></i>")
        } else {
            String::new()
        };
        let cls = if sessions.is_some() {
            "bars"
        } else {
            "bars bars-3"
        };
        let sess = sessions.map_or(String::new(), |s| format!("<small>{s}</small>"));
        format!(
            "<div class=\"{cls}\"><span class=\"row-label\">{label}</span>\
            <div class=\"bar-slot\"><div class=\"rail\" role=\"img\" aria-label=\"{pct_str}\" title=\"{pct_str}\">{fill}</div></div>\
            <b>{pct_str}</b>{sess}</div>"
        )
    };
    let of = |part: usize, whole: usize| {
        format!("{} of {}", fmt_int(part as i64), fmt_int(whole as i64))
    };

    // By tool, in display order, then all tools together.
    let tools: Vec<_> = super::data::TOOLS
        .iter()
        .filter_map(|t| a.by_tool.iter().find(|b| b.tool == *t))
        .filter(|b| b.top_level_sessions > 0)
        .collect();
    let mut by_tool = String::new();
    for b in &tools {
        by_tool.push_str(&bar_row(
            tool_label(p, &b.tool),
            b.subagent_token_share,
            Some(&b.tool),
            Some(of(b.sessions_with_subagents, b.top_level_sessions)),
        ));
    }
    if tools.len() > 1 {
        let (sub, total) = tools.iter().fold((0, 0), |(s, t), b| {
            (s + b.subagent_tokens, t + b.total_tokens)
        });
        by_tool.push_str(&bar_row(
            "All tools".into(),
            (total > 0).then(|| sub as f64 / total as f64),
            None,
            Some(of(
                a.totals.sessions_with_subagents,
                a.totals.top_level_sessions,
            )),
        ));
    }

    // By month: the last twelve, so no month name repeats.
    let months = &p.agent_months[p.agent_months.len().saturating_sub(12)..];
    let mut by_month = String::new();
    for m in months {
        let mut label = super::value_svg::month_abbr(&m.month);
        if m.partial {
            label.push_str(", so far");
        }
        by_month.push_str(&bar_row(
            label,
            (m.total_tokens > 0).then(|| m.subagent_tokens as f64 / m.total_tokens as f64),
            None,
            None,
        ));
    }

    // The figure the headline strip used to carry, now beside its definition.
    let (sub, total) = tools.iter().fold((0i64, 0i64), |(s, t), b| {
        (s + b.subagent_tokens, t + b.total_tokens)
    });
    let lead = if total > 0 {
        format!(
            "<p class=\"lead-figure\"><b>{}</b> of tokens, {}, went through subagent sessions{}.</p>",
            whole_pct_compact(Some(sub as f64 / total as f64)),
            window_span(p.window),
            match p.tool {
                Some(t) => format!(" in {}", esc(display_tool(t))),
                None => String::new(),
            }
        )
    } else {
        String::new()
    };

    let empty = nothing_here(p);
    let panel_html = |intro: &str, head: &str, rows: &str| {
        if rows.is_empty() {
            format!("<div class=\"panel\"><p>{intro}</p>{empty}</div>")
        } else {
            format!("<div class=\"panel\"><p>{intro}</p><div class=\"bar-list\">{head}{rows}</div></div>")
        }
    };
    let mut body = format!(
        "{lead}<figure class=\"chart-fig toggled handoff\">\
        <input type=\"radio\" class=\"sr\" name=\"handoff\" id=\"handoff-tool\" checked>\
        <input type=\"radio\" class=\"sr\" name=\"handoff\" id=\"handoff-month\">\
        <figcaption><div class=\"toggle\"><label for=\"handoff-tool\">By tool, {span}</label><label for=\"handoff-month\">By month, all time</label></div></figcaption>\
        {}{}</figure>",
        panel_html(
            "Subagent share of tokens, and sessions that started at least one subagent out of all top-level sessions.",
            "<div class=\"bars bars-head\" aria-hidden=\"true\"><span>Tool</span><span></span><span>Share</span><span>Sessions</span></div>",
            &by_tool
        ),
        panel_html(
            "Subagent share of tokens in each of the last twelve months. This view covers all time and does not follow the window selected above.",
            "<div class=\"bars bars-3 bars-head\" aria-hidden=\"true\"><span>Month</span><span></span><span>Share</span></div>",
            &by_month
        ),
        span = window_span(p.window),
    );

    if p.audience.is_public() {
        return body;
    } else if a.heaviest_fanouts.is_empty() {
        body.push_str("<p class=\"empty\">No session in this window spawned subagents.</p>");
    } else {
        body.push_str("<div class=\"table-wrap\" tabindex=\"0\" role=\"group\" aria-label=\"Heaviest fan-outs table\"><table class=\"ledger\"><caption>Heaviest fan-outs, by most subagents running at once</caption><thead><tr><th scope=\"col\">Session</th><th scope=\"col\" class=\"l\">Tool</th><th scope=\"col\">Subagents</th><th scope=\"col\">Max concurrent</th><th scope=\"col\">Subagent tokens</th><th scope=\"col\">Share of session</th></tr></thead><tbody>");
        for f in &a.heaviest_fanouts {
            let _ = write!(
                body,
                "<tr><td class=\"title\">{}</td><td class=\"l\">{}</td><td>{}</td><td>{}</td><td>{}</td><td>{}</td></tr>",
                title_cell(f.display_title.as_deref().or(f.title.as_deref())),
                tool_name(&f.tool),
                fmt_int(f.subagent_count as i64),
                fmt_int(f.max_concurrent_fanout as i64),
                fmt_int(f.subagent_tokens),
                fmt_pct(f.subagent_token_share)
            );
        }
        body.push_str("</tbody></table></div>");
    }

    // Coverage, as sentences, for the tools in scope.
    body.push_str("<div class=\"coverage\">");
    for (tool, c) in &a.coverage {
        if p.tool.is_some_and(|t| t != tool) {
            continue;
        }
        let _ = write!(
            body,
            "<p>{}{} {}</p>",
            tool_name(tool),
            if c.supported { ":" } else { " is not covered:" },
            esc(&c.note)
        );
    }
    for bt in &a.by_tool {
        if bt.parents_with_imported_children > 0 {
            let _ = write!(
                body,
                "<p>{} {} parents gained children through T3 delegation records, including {} timing-matched links.</p>",
                bt.parents_with_imported_children,
                tool_name(&bt.tool),
                bt.timing_matched_links
            );
        }
        if bt.unlinked_subagent_sessions > 0 {
            let _ = write!(
                body,
                "<p>{} {} subagent sessions have no linked parent in this window; their active time counts as separate top-level sessions. They count in the monthly token share but not in the per-tool rows or the fan-outs.</p>",
                fmt_int(bt.unlinked_subagent_sessions as i64),
                tool_name(&bt.tool)
            );
        }
    }
    body.push_str("</div>");
    body
}

fn title_cell(title: Option<&str>) -> String {
    match title {
        Some(t) if !t.trim().is_empty() => esc(t),
        _ => "<span class=\"untitled\">untitled session</span>".into(),
    }
}

fn all_tokens(t: &Tokens) -> i64 {
    t.input_tokens + t.cache_read_input_tokens + t.cache_creation_input_tokens + t.output_tokens
}

fn public_project(name: &str, url: Option<&str>) -> String {
    match url {
        Some(url) => format!(
            "<a href=\"{}\" rel=\"noopener\">{}</a>",
            esc(url),
            esc(name)
        ),
        None => esc(name),
    }
}

/// One project's bar: `width_pct` of the slot is its estimated cost against
/// the costliest project, and each segment is one tool's part of that cost,
/// so a segment's length reads in dollars like the bar's. Request shares go
/// in the tooltip. With no priced request anywhere the bars fall back to
/// request counts (`by_cost` false) and say so.
fn project_rail(
    p: &Page,
    tools: &[(String, i64, Option<f64>)],
    width_pct: f64,
    by_cost: bool,
) -> String {
    let requests: i64 = tools.iter().map(|t| t.1).sum();
    if requests == 0 {
        return String::new();
    }
    let name = |t: &str| {
        if p.audience.is_public() {
            display_tool(t).to_owned()
        } else {
            t.to_owned()
        }
    };
    let costs = tools
        .iter()
        .map(|t| format!("{} {}", name(&t.0), p.audience.usd(t.2, 0)))
        .collect::<Vec<_>>()
        .join(", ");
    let shares = tools
        .iter()
        .map(|t| format!("{} {:.0}%", name(&t.0), t.1 as f64 * 100.0 / requests as f64))
        .collect::<Vec<_>>()
        .join(", ");
    let label = if by_cost {
        format!("Estimated cost: {costs} · Share of requests: {shares}")
    } else {
        format!("Share of requests: {shares}")
    };
    let mut s = format!(
        "<div class=\"rail\" style=\"width:{width_pct:.1}%\" role=\"img\" aria-label=\"{0}\" title=\"{0}\">",
        esc(&label)
    );
    for (tool, reqs, cost) in tools {
        let weight = if by_cost {
            cost.unwrap_or(0.0).max(0.0)
        } else {
            *reqs as f64
        };
        if weight > 0.0 {
            let _ = write!(
                s,
                "<i data-tool=\"{}\" style=\"flex:{weight:.4}\"></i>",
                esc(tool)
            );
        }
    }
    s.push_str("</div>");
    s
}

fn projects_panel(p: &Page) -> String {
    let pr = &p.projects;
    if pr.lines.is_empty() {
        return nothing_here(p);
    }
    let public = p.audience.is_public();
    let mut body = String::new();
    if p.tool.is_none() {
        let present: Vec<String> = TOOLS
            .iter()
            .filter(|t| pr.lines.iter().any(|l| l.tools.iter().any(|x| x.0 == **t)))
            .map(|t| (*t).to_string())
            .collect();
        body.push_str(&tool_legend(&present));
    }

    let max_cost = pr
        .lines
        .iter()
        .filter_map(|l| l.row.tokens.estimated_cost_usd)
        .fold(0.0, f64::max);
    let max_reqs = pr
        .lines
        .iter()
        .map(|l| l.row.tokens.requests)
        .max()
        .unwrap_or(1)
        .max(1);

    body.push_str("<div class=\"bar-list projects-list\">");
    if public {
        body.push_str("<div class=\"bars bars-head\" aria-hidden=\"true\"><span>Project</span><span></span><span>Est. cost</span><span>Tokens</span></div>");
    } else {
        body.push_str("<div class=\"bars bars-5 bars-head\" aria-hidden=\"true\"><span>Project</span><span></span><span>Active</span><span>Est. cost</span><span>Tokens</span></div>");
    }
    for l in &pr.lines {
        let r = &l.row;
        let name = match (&r.project, &r.name) {
            (_, Some(name)) if public => public_project(name, l.project_url.as_deref()),
            (Some(path), Some(name)) => {
                format!("<span title=\"{}\">{}</span>", esc(path), esc(name))
            }
            _ => "<span class=\"untitled\">no known directory</span>".into(),
        };
        let frac = if max_cost > 0.0 {
            r.tokens.estimated_cost_usd.unwrap_or(0.0) / max_cost
        } else {
            r.tokens.requests as f64 / max_reqs as f64
        };
        let width_pct = if frac > 0.0 {
            (frac * 100.0).clamp(2.5, 100.0)
        } else {
            0.0
        };
        let toks = all_tokens(&r.tokens);
        let cost = p
            .audience
            .usd(r.tokens.estimated_cost_usd, r.tokens.unpriced_requests);
        let tok_tip = format!(
            "{} tokens · {} session{}",
            fmt_int(toks),
            fmt_int(r.sessions),
            if r.sessions == 1 { "" } else { "s" }
        );
        let cls = if public { "bars" } else { "bars bars-5" };
        let active_col = if public {
            String::new()
        } else {
            format!("<small>{}</small>", fmt_elapsed(l.active_seconds))
        };
        let _ = write!(
            body,
            "<div class=\"{cls}\"><span class=\"row-label\">{name}</span>\
            <div class=\"bar-slot\">{}</div>\
            {active_col}<b>{cost}</b><b class=\"muted-num\" title=\"{}\">{}</b></div>",
            project_rail(p, &l.tools, width_pct, max_cost > 0.0),
            esc(&tok_tip),
            fmt_compact_tokens(toks)
        );
    }
    body.push_str("</div>");

    let mut foot = String::new();
    if pr.count > pr.lines.len() {
        let _ = write!(
            foot,
            "The {} costliest of {} projects with activity in this window. ",
            pr.lines.len(),
            fmt_int(pr.count as i64)
        );
    }
    foot.push_str(if public {
        "Token counts include cached tokens. Linked projects are public on GitHub. Other project names are pseudonyms shared across this export. Hover a bar for each tool's cost and its share of requests."
    } else {
        "Hover a name for its full path. Bar length shows estimated cost and each segment a tool's part of it; hover a bar for request shares."
    });
    if pr.lines.iter().any(|l| l.row.tokens.unpriced_requests > 0) {
        foot.push_str(" * leaves out requests whose model has no price.");
    }
    let _ = write!(body, "<p class=\"note\">{foot}</p>");
    body
}

fn session_table(p: &Page, caption: &str, rows: &[SessionLine]) -> String {
    let title_header = if p.audience.is_public() {
        ""
    } else {
        "<th scope=\"col\">Session</th>"
    };
    let mut s = format!(
        "<div class=\"table-wrap\" tabindex=\"0\" role=\"group\" aria-label=\"{caption}\"><table class=\"ledger\"><caption>{caption}</caption><thead><tr>{title_header}<th scope=\"col\" class=\"l\">Tool</th><th scope=\"col\" class=\"l\">Project</th><th scope=\"col\">Active time</th><th scope=\"col\">Requests</th><th scope=\"col\">Est. cost</th></tr></thead><tbody>"
    );
    for r in rows {
        let project = match (&r.project, &r.project_name) {
            (_, Some(name)) if p.audience.is_public() => {
                public_project(name, r.project_url.as_deref())
            }
            (Some(path), Some(name)) => {
                format!("<span title=\"{}\">{}</span>", esc(path), esc(name))
            }
            (Some(path), None) => esc(&crate::project::project_name(path)),
            _ => "<span class=\"untitled\">none</span>".into(),
        };
        let title = if p.audience.is_public() {
            String::new()
        } else {
            format!(
                "<td class=\"title\">{}</td>",
                title_cell(r.title.as_deref())
            )
        };
        let _ = write!(
            s,
            "<tr>{title}<td class=\"l\">{}</td><td class=\"l\">{project}</td><td>{}</td><td>{}</td><td>{}</td></tr>",
            tool_name(&r.tool),
            fmt_elapsed(r.active_seconds),
            fmt_int(r.requests),
            p.audience.usd(r.cost_usd, r.unpriced)
        );
    }
    s.push_str("</tbody></table></div>");
    s
}

fn sessions_panel(p: &Page) -> String {
    let sl = &p.sessions;
    if sl.longest.is_empty() {
        return nothing_here(p);
    }
    let mut body = String::from("<div class=\"stack\">");
    body.push_str(&session_table(p, "Longest, by active time", &sl.longest));
    if sl.costliest.is_empty() {
        body.push_str("<p class=\"empty\">No priced requests in this window. Run <code>usage-habit-report rates update</code>, then any <code>query</code>, to price them.</p>");
    } else {
        body.push_str(&session_table(
            p,
            "Costliest, by estimated cost",
            &sl.costliest,
        ));
    }
    body.push_str("</div>");
    body
}

fn cache_panel(p: &Page) -> String {
    let t = &p.totals;
    if t.total.requests == 0 {
        return nothing_here(p);
    }
    let mut body = String::from(
        "<div class=\"table-wrap\" tabindex=\"0\" role=\"group\" aria-label=\"Cache use table\"><table class=\"ledger\"><thead><tr><th scope=\"col\">Tool</th><th scope=\"col\">Cache read</th><th scope=\"col\">All input</th><th scope=\"col\">Share</th><th scope=\"col\" class=\"l\"><span class=\"sr\">Bar</span></th></tr></thead><tbody>",
    );
    let row = |name: String, k: &Tokens, tool: Option<&str>, class: &str| {
        let ratio = super::data::cache_read_ratio(k);
        format!(
            "<tr{class}><th scope=\"row\">{name}</th><td>{}</td><td>{}</td><td>{}</td><td class=\"bar\">{}</td></tr>",
            fmt_int(k.cache_read_input_tokens),
            fmt_int(k.input_tokens + k.cache_read_input_tokens + k.cache_creation_input_tokens),
            fmt_pct(ratio),
            units(share_units(ratio.unwrap_or(0.0)), 20, true, tool)
        )
    };
    for r in &t.by_tool {
        body.push_str(&row(tool_name(&r.tool), &r.tokens, Some(&r.tool), ""));
    }
    if t.by_tool.len() > 1 {
        body.push_str(&row("All tools".into(), &t.total, None, " class=\"total\""));
    }
    body.push_str("</tbody></table></div>");
    let no_writes: Vec<String> = t
        .by_tool
        .iter()
        .filter(|r| r.tokens.cache_creation_input_tokens == 0)
        .map(|r| tool_name(&r.tool))
        .collect();
    if !no_writes.is_empty() {
        let _ = write!(
            body,
            "<p class=\"note\">No cache writes recorded for {} in this window, so {} share is cache reads over uncached input plus cache reads.</p>",
            and_list(&no_writes),
            if no_writes.len() == 1 { "its" } else { "their" }
        );
    }
    body
}

/// Maximum number of periods drawn in the stacked column chart.
const STACK_MAX_PERIODS: usize = 12;

fn short_period_label(label: &str, by_month: bool) -> String {
    if by_month {
        label.split(' ').next().unwrap_or(label).to_owned()
    } else {
        label.strip_prefix("from ").unwrap_or(label).to_owned()
    }
}

/// One drawing of the cost chart for a band of viewport widths. The bands are
/// in `dashboard.css`; each drawing is close to its band's column width, so
/// its text comes out near the page's other small text.
struct PlotSize {
    /// Class of the wrapper that `dashboard.css` shows or hides.
    class: &'static str,
    /// Class of the drawing, which sets `font` in the stylesheet.
    svg_class: &'static str,
    /// Prefix of the title and description ids.
    id: &'static str,
    width: f64,
    plot_h: f64,
    /// Room above the plot: at least one line of values, two where columns
    /// are close enough that the highest may have to clear the latest.
    top: f64,
    font: f64,
    max_col: f64,
}

const PLOT_SIZES: [PlotSize; 4] = [
    PlotSize { class: "wide", svg_class: "", id: "spend-w", width: 1184.0, plot_h: 276.0, top: 32.0, font: 14.0, max_col: 148.0 },
    PlotSize { class: "medium", svg_class: "", id: "spend-m", width: 840.0, plot_h: 250.0, top: 46.0, font: 14.0, max_col: 110.0 },
    PlotSize { class: "small", svg_class: "", id: "spend-s", width: 600.0, plot_h: 230.0, top: 46.0, font: 14.0, max_col: 84.0 },
    PlotSize { class: "narrow", svg_class: "spend-narrow", id: "spend-n", width: 360.0, plot_h: 208.0, top: 42.0, font: 12.0, max_col: 56.0 },
];

/// Width of `text` in the monospace face at `font`, a little over the 0.60 to
/// 0.62 em its characters take.
pub(super) fn mono_width(text: &str, font: f64) -> f64 {
    text.chars().count() as f64 * font * 0.625
}

/// A rectangle in a drawing's own units.
#[derive(Clone, Copy)]
struct Area {
    x0: f64,
    x1: f64,
    y0: f64,
    y1: f64,
}

impl Area {
    /// Centred text on `baseline`, with a hair of space on every side.
    fn text(mid: f64, baseline: f64, width: f64, font: f64) -> Area {
        Area {
            x0: mid - width / 2.0 - 1.5,
            x1: mid + width / 2.0 + 1.5,
            y0: baseline - font * 0.8,
            y1: baseline + font * 0.25,
        }
    }

    fn meets(&self, o: &Area) -> bool {
        self.x0 < o.x1 && o.x0 < self.x1 && self.y0 < o.y1 && o.y0 < self.y1
    }
}

/// Stacked column chart for both weekly and monthly windows, with clean
/// rounded gridlines, direct totals, and dashed pace projection on the
/// partial current month.
fn spend_chart(p: &Page) -> String {
    // One week alone would be a single column repeating the headline, so that
    // window shows the last twelve weeks with its own week drawn in full.
    let context = p.window == Window::OneWeek;
    let sp = if context { &p.spend_context } else { &p.spend };
    if sp.periods.is_empty() {
        return String::new();
    }
    let last = sp.periods.len().saturating_sub(1);
    let first = sp.periods.len().saturating_sub(STACK_MAX_PERIODS);
    let rows: Vec<_> = sp
        .periods
        .iter()
        .enumerate()
        .skip(first)
        .map(|(i, per)| {
            let costs: Vec<f64> = per.cells.iter().map(|c| c.0.unwrap_or(0.0)).collect();
            let projected = if sp.by_month && i == last {
                sp.current.as_ref().map(|cur| {
                    costs
                        .iter()
                        .zip(&cur.covered)
                        .map(|(c, d)| {
                            if *d >= 1.0 {
                                c * cur.days / d.min(cur.days)
                            } else {
                                *c
                            }
                        })
                        .sum::<f64>()
                })
            } else {
                None
            };
            (per, costs, projected)
        })
        .collect();

    let peak = rows
        .iter()
        .map(|(_, c, proj)| c.iter().sum::<f64>().max(proj.unwrap_or(0.0)))
        .fold(0.0, f64::max);
    if peak <= 0.0 {
        return String::new();
    }

    let step = nice_step(peak, 4);
    let axis_max = step * 4.0;
    // The table's totals: each is rounded on its own in the public export,
    // where the sum of the rounded parts can sit a dollar off.
    let row_totals = if context {
        sp.totals().rows
    } else {
        p.spend_totals.rows.clone()
    };
    let totals: Vec<f64> = rows
        .iter()
        .enumerate()
        .map(|(k, (_, c, _))| {
            row_totals
                .get(first + k)
                .filter(|_| row_totals.len() == sp.periods.len())
                .and_then(|r| r.0)
                .unwrap_or_else(|| c.iter().sum())
        })
        .collect();
    let desc: String = rows
        .iter()
        .zip(&totals)
        .map(|((per, _, projected), &total)| {
            let mut s = format!("{}: est. {}", per.label, fmt_usd_whole(total));
            if let Some(v) = projected {
                let _ = write!(s, ", on pace for {}", fmt_usd_whole(*v));
            }
            s
        })
        .collect::<Vec<_>>()
        .join("; ");

    // The dashed outline's value, where a projection rises above its column.
    let outlines: Vec<Option<f64>> = rows
        .iter()
        .zip(&totals)
        .map(|((_, _, proj), total)| proj.filter(|v| v > total))
        .collect();
    let newest = rows.len() - 1;
    let highest = (0..rows.len())
        .max_by(|a, b| totals[*a].total_cmp(&totals[*b]))
        .unwrap_or(newest);

    let draw = |size: &PlotSize| -> String {
        let &PlotSize { svg_class, id, width, plot_h, top, font, max_col, .. } = size;
        let widest = |labels: &[String]| {
            labels.iter().map(|l| mono_width(l, font)).fold(0.0, f64::max)
        };
        let scale: Vec<String> = (0..=4).map(|j| fmt_usd_whole(step * j as f64)).collect();
        let left = (widest(&scale) + 12.0).max(if font < 14.0 { 0.0 } else { 68.0 });
        let base = top + plot_h;
        let total_h = base + 38.0;
        let n = rows.len() as f64;
        let col = |dx: f64| (dx * 0.62).min(max_col).max(12.0);
        // Right margin: the newest value starts clear of the column before it
        // and must still end inside the drawing.
        let newest_w = mono_width(&fmt_usd_whole(outlines[newest].unwrap_or(totals[newest])), font);
        let dx = (width - left - 12.0) / n;
        let right = (newest_w + 8.0 - 1.5 * dx + col(dx) / 2.0).max(12.0);
        let plot_w = width - left - right;
        let dx = plot_w / n;
        let col_w = col(dx);
        let sy = plot_h / axis_max;
        let mid = |i: usize| left + (i as f64 + 0.5) * dx;

        // What a value may not touch: the scale, the columns, the outline.
        let mut taken: Vec<Area> = scale
            .iter()
            .enumerate()
            .map(|(j, l)| {
                let w = mono_width(l, font);
                Area::text(left - 8.0 - w / 2.0, base - step * j as f64 * sy + 4.5, w, font)
            })
            .collect();
        for (i, total) in totals.iter().enumerate() {
            let (x0, x1) = (mid(i) - col_w / 2.0, mid(i) + col_w / 2.0);
            let y = base - total * sy;
            taken.push(Area { x0, x1, y0: y, y1: base });
            if let Some(v) = outlines[i] {
                let y0 = base - v * sy;
                for (x0, x1, y1) in [(x0 - 1.0, x0 + 1.0, y), (x1 - 1.0, x1 + 1.0, y), (x0, x1, y0 + 1.0)] {
                    taken.push(Area { x0, x1, y0: y0 - 1.0, y1 });
                }
            }
        }

        // Values above the columns. The newest and the highest always show,
        // moved aside or up a line if they must; the rest, largest first, show
        // only where they fit centred. The table below the chart has them all.
        let mut values: Vec<Vec<(f64, f64, String, bool)>> = vec![Vec::new(); rows.len()];
        // A projection is set apart (lighter and slanted, as its outline is
        // dashed), so it is not read as a month's cost beside the finished
        // months.
        let mut place = |i: usize, v: f64, lift: f64, keep: bool, projected: bool| {
            let label = fmt_usd_whole(v);
            let w = mono_width(&label, font);
            let baseline = base - v * sy - lift;
            let lines = if keep { 2 } else { 1 };
            let nudges = if keep { w as usize } else { 0 };
            for line in 0..lines {
                let y = baseline - line as f64 * font * 1.15;
                for nudge in 0..=nudges {
                    for side in [1.0, -1.0] {
                        let x = mid(i) + side * nudge as f64;
                        let area = Area::text(x, y, w, font);
                        if area.x0 >= 0.0
                            && area.x1 <= width
                            && area.y0 >= 0.0
                            && !taken.iter().any(|t| t.meets(&area))
                        {
                            taken.push(area);
                            values[i].push((x, y, label, projected));
                            return;
                        }
                    }
                }
            }
        };
        place(
            newest,
            outlines[newest].unwrap_or(totals[newest]),
            9.0,
            true,
            outlines[newest].is_some(),
        );
        if highest != newest {
            place(highest, totals[highest], 9.0, true, false);
        }
        let mut rest: Vec<usize> = (0..rows.len())
            .filter(|i| totals[*i] > 0.0 && *i != highest && *i != newest)
            .collect();
        rest.sort_by(|a, b| totals[*b].total_cmp(&totals[*a]));
        if outlines[newest].is_some() && totals[newest] > 0.0 {
            // The month so far, inside its outline.
            rest.push(newest);
        }
        for i in rest {
            place(i, totals[i], 9.0, false, false);
        }

        // Dates count back from the newest column in even steps wide enough
        // for the longest one.
        let ticks: Vec<String> = rows
            .iter()
            .map(|(per, ..)| short_period_label(&per.label, sp.by_month))
            .collect();
        let stride = ((widest(&ticks) + 5.0) / dx).ceil().max(1.0) as usize;

        let mut g = String::new();
        for (j, label) in scale.iter().enumerate() {
            let y = base - step * j as f64 * sy;
            let _ = write!(
                g,
                "<path d=\"M{left:.0} {y:.1}L{:.0} {y:.1}\" class=\"grid\"/><text x=\"{:.1}\" y=\"{:.1}\" text-anchor=\"end\">{label}</text>",
                width - 4.0,
                left - 8.0,
                y + 4.5,
            );
        }

        for (i, (per, costs, projected)) in rows.iter().enumerate() {
            let mid = mid(i);
            let x = mid - col_w / 2.0;
            let total = totals[i];
            let parts = sp
                .tools
                .iter()
                .zip(costs)
                .filter(|(_, c)| **c > 0.0)
                .map(|(t, c)| format!("{} {}", display_tool(t), fmt_usd_whole(*c)))
                .collect::<Vec<_>>()
                .join(", ");
            let mut tip = format!("{}: est. {}", per.label, fmt_usd_whole(total));
            if !parts.is_empty() {
                let _ = write!(tip, " ({parts})");
            }
            if let Some(v) = projected {
                let _ = write!(tip, ", on pace for {}", fmt_usd_whole(*v));
            }
            let faded = if context && i + 1 < rows.len() {
                " class=\"ctx\""
            } else {
                ""
            };
            let _ = write!(g, "<g{faded}><title>{}</title>", esc(&tip));

            let mut y = base;
            for (t, c) in sp.tools.iter().zip(costs) {
                let h = (*c).max(0.0) * sy;
                if h <= 0.0 {
                    continue;
                }
                y -= h;
                let _ = write!(
                    g,
                    "<rect x=\"{x:.1}\" y=\"{y:.1}\" width=\"{col_w:.1}\" height=\"{h:.1}\" fill=\"var(--{})\"/>",
                    esc(t)
                );
            }

            if let Some(v) = outlines[i] {
                let pz = base - v * sy;
                let _ = write!(
                    g,
                    "<path d=\"M{x:.1} {y:.1}V{pz:.1}h{col_w:.1}V{y:.1}\" stroke=\"currentColor\" stroke-width=\"2\" stroke-dasharray=\"5 4\" fill=\"none\"/>"
                );
            }
            for (x, y, label, projected) in &values[i] {
                let cls = if *projected { "num halo proj" } else { "num halo" };
                let _ = write!(
                    g,
                    "<text x=\"{x:.1}\" y=\"{y:.1}\" text-anchor=\"middle\" class=\"{cls}\">{label}</text>"
                );
            }
            if (newest - i) % stride == 0 {
                let _ = write!(
                    g,
                    "<text x=\"{mid:.1}\" y=\"{:.1}\" text-anchor=\"middle\">{}</text>",
                    base + 22.0,
                    esc(&ticks[i])
                );
            }
            g.push_str("</g>");
        }

        let cls = if svg_class.is_empty() {
            String::new()
        } else {
            format!(" class=\"{svg_class}\"")
        };
        format!(
            "<svg{cls} viewBox=\"0 0 {width:.0} {total_h:.0}\" role=\"img\" aria-labelledby=\"{id}-title {id}-desc\">\
            <title id=\"{id}-title\">Estimated API cost by {}</title>\
            <desc id=\"{id}-desc\">{}</desc>{g}</svg>",
            if sp.by_month { "month" } else { "week" },
            esc(&desc)
        )
    };

    let public = matches!(p.audience, Audience::Public { .. });
    // The public export is cut on whole weeks, so a column is a calendar week.
    let column = if public {
        "Each column covers one calendar week from the date shown."
    } else {
        "Each column covers seven days from the date shown."
    };
    let mut out = tool_legend(&sp.tools);
    for size in &PLOT_SIZES {
        let _ = write!(out, "<div class=\"plot {}\">{}</div>", size.class, draw(size));
    }
    if context {
        let _ = write!(out, "<p class=\"note\">{column} The last column is this window; the eleven weeks before it are drawn lighter for scale.</p>");
    } else if sp.by_month && sp.current.is_some() {
        // The public page projects every tool from the start of the month.
        out.push_str(if public {
            "<p class=\"note\">A month is the whole calendar weeks that fall mostly inside it: four or five weeks. The dashed outline and the slanted figure above it project the current month from its full weeks so far.</p>"
        } else {
            "<p class=\"note\">The dashed outline and the slanted figure above it project the current month at each tool's pace so far.</p>"
        });
    } else if !sp.by_month {
        let _ = write!(out, "<p class=\"note\">{column}</p>");
    } else if public {
        out.push_str("<p class=\"note\">A month is the whole calendar weeks that fall mostly inside it: four or five weeks.</p>");
    }
    out
}

/// Fewest closed windows a tool needs for a bar.
const BANDS_MIN_WINDOWS: i64 = 5;
const BAND_NAMES: [&str; 4] = ["Under 25%", "25–75%", "75–99%", "Ran out"];
const BAND_TONES: [&str; 4] = ["h1", "h2", "h3", "h5"];

/// Every closed limit window as one bar per tool and window length, split by
/// how full the window got before it reset. Five-hour and weekly rows share
/// one grid and one 0 to 100 % axis, so the two lengths compare by eye.
fn limits_panel(p: &Page) -> String {
    let legend: String = BAND_NAMES
        .iter()
        .zip(BAND_TONES)
        .map(|(name, tone)| {
            format!("<span><i class=\"dot\" style=\"--tone:var(--{tone})\"></i>{name}</span>")
        })
        .collect();
    let legend = format!("<div class=\"tools\">{legend}</div>");

    let mut list = String::new();
    for window in ["session", "weekly"] {
        let rows: Vec<_> = p
            .limit_bands
            .iter()
            .filter(|b| b.window == window && b.windows >= BANDS_MIN_WINDOWS)
            .collect();
        let Some(first) = rows.first() else {
            continue;
        };
        let group = if window == "weekly" {
            "Weekly windows".to_owned()
        } else {
            format!("{}-hour windows", first.window_hours)
        };
        let _ = write!(list, "<h3 class=\"bar-group\">{group}</h3>");
        for b in &rows {
            let desc = (0..4)
                .map(|j| format!("{} of {} windows {}", b.bands[j], b.windows, BAND_NAMES[j]))
                .collect::<Vec<_>>()
                .join(" · ");
            let mut segs = String::new();
            for (j, &n) in b.bands.iter().enumerate() {
                if n > 0 {
                    let _ = write!(
                        segs,
                        "<i style=\"--tone:var(--{});flex:{n}\" title=\"{}: {n} of {} windows {}\"></i>",
                        BAND_TONES[j],
                        esc(display_tool(&b.tool)),
                        b.windows,
                        BAND_NAMES[j]
                    );
                }
            }
            let _ = write!(
                list,
                "<div class=\"bars\"><span class=\"row-label\">{}</span>\
                <div class=\"bar-slot\"><div class=\"rail\" role=\"img\" aria-label=\"{}, {group}: {desc}\" title=\"{desc}\">{segs}</div></div>\
                <b>{} of {}</b><small>ran out</small></div>",
                tool_label(p, &b.tool),
                esc(display_tool(&b.tool)),
                fmt_int(b.bands[3]),
                fmt_int(b.windows)
            );
        }
    }
    if list.is_empty() {
        return format!(
            "<figure class=\"chart-fig limits\"><p class=\"empty\">No tool has {BANDS_MIN_WINDOWS} closed limit windows in this window yet, which is too few to chart.</p></figure>"
        );
    }
    format!(
        "<figure class=\"chart-fig limits\"><div class=\"bar-list\">{list}\
        <div class=\"bars bars-axis\" aria-hidden=\"true\"><span class=\"axis-name\">Share of closed windows</span><span class=\"bar-slot axis\"><i>0%</i><i>25%</i><i>50%</i><i>75%</i><i>100%</i></span><span></span><span></span></div>\
        </div>{legend}</figure>"
    )
}

fn spend_panel(p: &Page) -> String {
    let sp = &p.spend;
    if p.totals.total.requests == 0 || sp.periods.is_empty() {
        return nothing_here(p);
    }
    let period = if sp.by_month { "Month" } else { "Week" };
    let mut body = spend_chart(p);
    // The one-week chart shows twelve weeks, so its ledger lists the same
    // twelve, without a total row: the window's total is the last row.
    let context = p.window == Window::OneWeek && !p.spend_context.periods.is_empty();
    let context_totals = p.spend_context.totals();
    let (sp, row_totals) = if context {
        (&p.spend_context, &context_totals.rows)
    } else {
        (sp, &p.spend_totals.rows)
    };
    let summary_label = if context {
        "Exact weekly figures, last 12 weeks"
    } else if sp.by_month {
        "Exact monthly figures"
    } else {
        "Exact weekly figures"
    };
    let _ = write!(
        body,
        "<details class=\"spend-counts\"><summary>{summary_label}</summary><div class=\"table-wrap\" tabindex=\"0\" role=\"region\" aria-label=\"{summary_label}\"><table class=\"ledger quiet\"><thead><tr><th scope=\"col\">{period}</th>"
    );
    for t in &sp.tools {
        let _ = write!(body, "<th scope=\"col\">{}</th>", tool_label(p, t));
    }
    let multi = sp.tools.len() > 1;
    if multi {
        body.push_str("<th scope=\"col\">Total</th>");
    }
    body.push_str("</tr></thead><tbody>");
    for (per, total) in sp.periods.iter().zip(row_totals) {
        let _ = write!(body, "<tr><th scope=\"row\">{}</th>", esc(&per.label));
        for (cost, unpriced) in &per.cells {
            let _ = write!(body, "<td>{}</td>", p.audience.usd(*cost, *unpriced));
        }
        if multi {
            let _ = write!(body, "<td>{}</td>", p.audience.usd(total.0, total.1));
        }
        body.push_str("</tr>");
    }
    let all = p.spend_totals.all;
    if !context {
        body.push_str("<tr class=\"total\"><th scope=\"row\">Total</th>");
        for (cost, unpriced) in &p.spend_totals.columns {
            let _ = write!(body, "<td>{}</td>", p.audience.usd(*cost, *unpriced));
        }
        if multi {
            let _ = write!(body, "<td>{}</td>", p.audience.usd(all.0, all.1));
        }
        body.push_str("</tr>");
    }
    body.push_str("</tbody></table></div>");
    if all.1 > 0 {
        let _ = write!(
            body,
            "<p class=\"note\">* leaves out {} requests whose model has no price.</p>",
            fmt_int(all.1)
        );
    }
    body.push_str("</details>");
    if p.audience.is_public() {
        body.push_str(&cache_sentence(p));
    }
    body
}

/// One line on prompt caching for the public spend section, which stands in
/// for the private cache-read table: the all-tools share, then each tool's.
fn cache_sentence(p: &Page) -> String {
    let t = &p.totals;
    let pct = |k: &Tokens| whole_pct_compact(super::data::cache_read_ratio(k));
    let per_tool: Vec<String> = t
        .by_tool
        .iter()
        .map(|r| format!("{} {}", tool_label(p, &r.tool), pct(&r.tokens)))
        .collect();
    let per_tool = if t.by_tool.len() > 1 {
        format!(" ({})", and_list(&per_tool))
    } else {
        String::new()
    };
    format!(
        "<p class=\"note\">{} of input tokens were cache reads{per_tool}, priced at the cheaper cache rate.</p>",
        pct(&t.total)
    )
}

fn spend_section(p: &Page) -> String {
    let scope = scope(p);
    let title = if p.audience.is_public() {
        "Estimated API cost"
    } else if p.spend.by_month {
        "Spend by month"
    } else {
        "Spend by week"
    };
    let note = if p.audience.is_public() {
        "Usage at API list prices. Subscription charges are separate. Figures round independently to the nearest dollar.".to_string()
    } else {
        format!(
            "{scope} Estimated cost {}. Each column adds up to the estimated API cost.",
            if p.spend.by_month {
                "by local calendar month"
            } else {
                "by week, counted back from now"
            }
        )
    };
    section("spend", title, &note, &spend_panel(p))
}

fn models_section(p: &Page) -> String {
    let since = since_flag(p);
    let scope = scope(p);
    let tool_rows = match p.tool {
        Some(t) => format!(" ({t} rows)"),
        None => String::new(),
    };
    let title = if p.audience.is_public() {
        "Task mix by model"
    } else {
        "Model by task kind"
    };
    let note = if p.audience.is_public() {
        "Each cell is the share of that model's requests spent on a task kind, and every bar is drawn on the same 0 to 100% scale. Models run from most to fewest requests, task kinds from most to least common. A subagent counts under its parent's task.".to_string()
    } else {
        format!(
            "{scope} Each cell is the share of that model's requests under a task label, every bar on the same 0 to 100% scale; a subagent counts under its parent's label. Column totals of the exact counts match the label totals of <code>query summary --group-by label{since}</code>{tool_rows}."
        )
    };
    section("models", title, &note, &models_panel(p))
}

fn agents_section(p: &Page) -> String {
    let since = since_flag(p);
    let scope = scope(p);
    let tool_rows = match p.tool {
        Some(t) => format!(" ({t} row of by_tool)"),
        None => String::new(),
    };
    let title = if p.audience.is_public() {
        "Work handed to subagents"
    } else {
        "How much of my work I hand to subagents"
    };
    let note = if p.audience.is_public() {
        "A subagent is a helper session that the main agent starts for one part of a task and that reports back when done. The share is subagent tokens over all tokens, counting uncached input and output.".to_string()
    } else {
        format!(
            "{scope} A subagent is a helper session the main agent starts for one part of a task. The share is subagent tokens over all tokens, uncached input plus output. Figures match <code>query agents{since}</code>{tool_rows}."
        )
    };
    section("agents", title, &note, &agents_panel(p))
}

fn projects_section(p: &Page) -> String {
    let since = since_flag(p);
    let scope = scope(p);
    let idle_minutes = crate::store::IDLE_GAP_SECONDS / 60;
    let title = if p.audience.is_public() {
        "Cost by project"
    } else {
        "Time and cost by project"
    };
    let note = if p.audience.is_public() {
        "Bar length is estimated API cost, and each coloured segment is the part of that cost from one tool.".to_string()
    } else {
        format!(
            "{scope} Sessions, tokens and cost match <code>query projects{since}</code>{}. Active time adds up top-level sessions after removing gaps longer than {idle_minutes} minutes. Linked child activity bridges their parent's gaps; unlinked children count separately.",
            match p.tool {
                Some(t) => format!(" counting {t} only"),
                None => String::new(),
            }
        )
    };
    section("projects", title, &note, &projects_panel(p))
}

fn limits_section(p: &Page) -> String {
    let scope = scope(p);
    let title = if p.audience.is_public() {
        "How often a window ran out"
    } else {
        "How often I exhaust a window limit"
    };
    let note = if p.audience.is_public() {
        "Closed plan windows only, by how full each got before it reset. A bar needs at least five windows; windows that were never opened and model pools are left out.".to_string()
    } else {
        format!("{scope} Closed windows of each plan's own limits, by how full each got; windows never opened and pools are left out.")
    };
    section("limits", title, &note, &limits_panel(p))
}

fn panels(p: &Page) -> String {
    let mut s = String::new();
    if p.audience.is_public() {
        // Editorial flow for public visitors: spend -> models -> agents -> projects -> limits.
        s.push_str(&spend_section(p));
        s.push_str(&models_section(p));
        s.push_str(&agents_section(p));
        s.push_str(&projects_section(p));
        s.push_str(&limits_section(p));
        return s;
    }
    let since = since_flag(p);
    let scope = scope(p);
    s.push_str(&models_section(p));
    s.push_str(&agents_section(p));
    s.push_str(&projects_section(p));
    s.push_str(&section(
        "sessions",
        "Longest and costliest sessions",
        &format!(
            "{scope} Top-level sessions with a request in the window. Active time covers the whole session and its linked children; requests and cost count its own requests in the window, as <code>query session &lt;id&gt;{since}</code> does. Titles are the first line of the opening prompt."
        ),
        &sessions_panel(p),
    ));
    s.push_str(&section(
        "cache",
        "Cache-read ratio",
        &format!(
            "{scope} Cache-read tokens as a share of all input: uncached, cache read and cache write. Same figures as the estimated API cost section."
        ),
        &cache_panel(p),
    ));
    s.push_str(&spend_section(p));
    s.push_str(&limits_section(p));
    s
}

pub fn render(p: &Page) -> String {
    let mut s = head(
        "Usage habits",
        if p.audience.is_public() {
            "AI coding tool usage: API-rate cost by week and month, task mix by model, subagent share, and cost by project."
        } else {
            "AI coding tool usage habits: hourly activity, API-rate spend, model task mix, and subagent share."
        },
        &p.audience,
    );

    let value_href = if p.audience.is_public() {
        super::snapshot::VALUE_FILENAME
    } else {
        "/value"
    };
    let self_href = href(p, p.window, p.tool);
    s.push_str(&masthead(&self_href, value_href, false, &p.audience));

    s.push_str("<main>\n<div class=\"flex title-block\"><div><h1>Usage habits</h1>");
    let provenance = if p.facts.requests == 0 {
        "The store is empty.".to_string()
    } else {
        format!(
            "All time: {} sessions and {} requests{}. The figures below cover the window selected.",
            fmt_int(p.facts.sessions),
            fmt_int(p.facts.requests),
            match &p.first_label {
                Some(f) => format!(" since {}", esc(f)),
                None => String::new(),
            },
        )
    };
    let _ = writeln!(s, "<p class=\"provenance\">{provenance}</p></div>");
    let _ = writeln!(
        s,
        "<div class=\"meta-right\">{}</div></div>",
        window_sentence(p)
    );
    s.push_str(&controls(p));
    s.push_str(&hero_metrics(p));

    // Private pages only: the public model carries no heatmap to render.
    if let Some(h) = &p.heatmap {
        let activity_note = format!(
            "{} Colour is uncached input plus output tokens per week{}.{}",
            window_sentence(p),
            match p.tool {
                Some(t) => format!(" for {t}"),
                None => String::new(),
            },
            busiest_hour_sentence(h)
        );
        s.push_str(&section(
            "activity",
            "Activity by weekday and hour",
            &activity_note,
            &activity(p, h),
        ));
    }

    let cmd = match p.window.since_arg() {
        Some(a) => format!("query summary --since {a}"),
        None => "query summary".to_string(),
    };
    let note = match p.tool {
        Some(t) => {
            format!("Same window. The {t} row matches the {t} rows of <code>{cmd}</code> added up.")
        }
        None => format!("Same window. The total row matches <code>{cmd}</code>."),
    };
    if !p.audience.is_public() {
        s.push_str(&section("totals", "Estimated API cost", &note, &totals(p)));
    }
    s.push_str(&panels(p));
    s.push_str("</main>\n<footer>\n<p>");
    if p.audience.is_public() {
        let _ = write!(
            s,
            "De-identified export with nothing finer than weekly totals, in whole weeks to {}. Window: {}. Costs are estimates at API list prices, rounded to the nearest dollar{}.",
            esc(&p.now_label),
            p.window.label(),
            match &p.rates_fetched_at {
                Some(t) => format!(", rates fetched {}", esc(t)),
                None => String::new(),
            },
        );
    } else {
        let _ = write!(
            s,
            "Costs are estimates at LiteLLM list prices{}. Data loaded in {:.0} ms.",
            match &p.rates_fetched_at {
                Some(t) => format!(", rates fetched {}", esc(t)),
                None => String::new(),
            },
            p.load_ms
        );
    }
    s.push_str("</p>\n</footer>\n<script>\n");
    s.push_str(JS);
    if p.heatmap.is_some() {
        s.push_str(ACTIVITY_JS);
    }
    s.push_str("</script>\n</body>\n</html>\n");
    s
}

/// The page when there is no store file yet.
pub fn render_missing(db_path: &str) -> String {
    let mut s = head("Usage habits", "AI coding tool usage habits.", &Audience::Private);
    s.push_str(&masthead("/", "/value", false, &Audience::Private));
    s.push_str("<main>\n<div class=\"flex title-block\"><div><h1>Usage habits</h1>\n");
    let _ = write!(
        s,
        "<p class=\"provenance\">No store at <code>{}</code>.</p></div></div>\n<p class=\"empty\">No usage recorded yet. Run <code>usage-habit-report scan</code> to read your logs, then reload.</p>\n</main>\n</body>\n</html>\n",
        esc(db_path)
    );
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_session_tables_link_repositories_and_private_tables_keep_paths() {
        let store = crate::serve::data::tests::panel_fixture();
        let mut page = super::super::routes::load_page(
            &store.conn,
            super::super::routes::Params {
                window: Some(Window::All),
                tool: None,
            },
            crate::serve::data::tests::NOW,
            &chrono::Local,
            None,
        )
        .unwrap();
        for line in page
            .sessions
            .longest
            .iter_mut()
            .chain(&mut page.sessions.costliest)
        {
            line.project = Some("/home/demo/public-checkout".into());
            line.project_name = Some("public-repo".into());
            line.project_url = Some("https://github.com/demo/public-repo".into());
        }
        for rows in [&page.sessions.longest, &page.sessions.costliest] {
            assert!(!rows.is_empty());
            let local = session_table(&page, "fixture", rows);
            assert!(
                local.contains("<span title=\"/home/demo/public-checkout\">public-repo</span>")
            );
            assert!(!local.contains("https://github.com/"));
        }
        page.audience = Audience::Public {
            windows: Window::ALL.to_vec(),
        };
        for rows in [&page.sessions.longest, &page.sessions.costliest] {
            let public = session_table(&page, "fixture", rows);
            assert!(public.contains(
                "<a href=\"https://github.com/demo/public-repo\" rel=\"noopener\">public-repo</a>"
            ));
            assert!(!public.contains("/home/demo/"));
        }
    }

    /// A project's bar is as long as its cost, so each segment must be one
    /// tool's part of that cost, and the parts must add up to the bar.
    #[test]
    fn project_segments_are_per_tool_cost_and_sum_to_the_bar() {
        let store = crate::serve::data::tests::panel_fixture();
        let page = super::super::routes::load_page(
            &store.conn,
            super::super::routes::Params {
                window: Some(Window::All),
                tool: None,
            },
            crate::serve::data::tests::NOW,
            &chrono::Local,
            None,
        )
        .unwrap();
        let mut mixed = 0;
        for line in &page.projects.lines {
            let Some(total) = line.row.tokens.estimated_cost_usd else {
                continue;
            };
            let rail = project_rail(&page, &line.tools, 50.0, true);
            let flexes: Vec<f64> = rail
                .split("style=\"flex:")
                .skip(1)
                .map(|s| s[..s.find('"').unwrap()].parse().unwrap())
                .collect();
            let costs: Vec<f64> = line
                .tools
                .iter()
                .filter_map(|t| t.2.filter(|c| *c > 0.0))
                .collect();
            assert_eq!(flexes.len(), costs.len());
            for (f, c) in flexes.iter().zip(&costs) {
                assert!((f - c).abs() < 1e-3, "segment {f} is not cost {c}");
            }
            assert!((flexes.iter().sum::<f64>() - total).abs() < 1e-3);
            assert!(rail.contains("Estimated cost: "));
            assert!(rail.contains("Share of requests: "));
            if line.tools.len() > 1 {
                mixed += 1;
                // Requests and cost split differently, so the old request
                // weights would draw different segments.
                let requests: i64 = line.tools.iter().map(|t| t.1).sum();
                assert!(line.tools.iter().any(|t| {
                    let by_requests = t.1 as f64 / requests as f64;
                    let by_cost = t.2.unwrap_or(0.0) / total;
                    (by_requests - by_cost).abs() > 0.01
                }));
            }
        }
        assert!(mixed > 0, "fixture has a project used from two tools");
        // With no priced request anywhere the bars fall back to requests.
        let fallback = project_rail(
            &page,
            &[("codex".into(), 3, None), ("claude-code".into(), 1, None)],
            50.0,
            false,
        );
        assert!(fallback.contains("flex:3.0000") && !fallback.contains("Estimated cost"));
    }

    /// A box in a plot's own units: x from, x to, y from, y to, and its text.
    type PlotBox = (f64, f64, f64, f64, String);

    fn attr(tag: &str, name: &str) -> Option<String> {
        let from = tag.find(&format!(" {name}=\""))? + name.len() + 3;
        Some(tag[from..].split('"').next()?.to_owned())
    }

    /// Every drawing in the cost chart: its size, text boxes and bars. A
    /// character is taken as 0.6 of the font size, the advance of the page's
    /// monospace fonts; a line is 0.75 above the baseline and 0.2 below.
    fn plots(chart: &str) -> Vec<(f64, Vec<PlotBox>, Vec<PlotBox>)> {
        chart
            .split("<svg")
            .skip(1)
            .map(|svg| {
                let head = svg.split('>').next().unwrap();
                let size = if head.contains("spend-narrow") { 12.0 } else { 14.0 };
                let view = attr(head, "viewBox").unwrap();
                let width: f64 = view.split(' ').nth(2).unwrap().parse().unwrap();
                let num = |tag: &str, name: &str| -> f64 { attr(tag, name).unwrap().parse().unwrap() };
                let texts = svg
                    .split("<text")
                    .skip(1)
                    .map(|t| {
                        let (tag, rest) = t.split_once('>').unwrap();
                        let words = rest.split('<').next().unwrap().to_owned();
                        let w = words.chars().count() as f64 * size * 0.6;
                        let (x, y) = (num(tag, "x"), num(tag, "y"));
                        let left = match attr(tag, "text-anchor").as_deref() {
                            Some("middle") => x - w / 2.0,
                            Some("end") => x - w,
                            _ => x,
                        };
                        (left, left + w, y - size * 0.75, y + size * 0.2, words)
                    })
                    .collect();
                let bars = svg
                    .split("<rect")
                    .skip(1)
                    .map(|t| {
                        let tag = t.split('>').next().unwrap();
                        let (x, y) = (num(tag, "x"), num(tag, "y"));
                        (x, x + num(tag, "width"), y, y + num(tag, "height"), "bar".into())
                    })
                    .collect();
                (width, texts, bars)
            })
            .collect()
    }

    fn hit(a: &PlotBox, b: &PlotBox) -> bool {
        a.0 < b.1 && b.0 < a.1 && a.2 < b.3 && b.2 < a.3
    }

    /// No text on text, no text past the plot, no value on a bar.
    fn assert_clear(name: &str, chart: &str) {
        for (width, texts, bars) in plots(chart) {
            for (i, a) in texts.iter().enumerate() {
                assert!(a.0 >= 0.0 && a.1 <= width && a.2 >= 0.0, "{name} {width}: {a:?} is cut off");
                for b in texts[..i].iter().chain(&bars) {
                    assert!(!hit(a, b), "{name} {width}: {a:?} meets {b:?}");
                }
            }
        }
    }

    fn cost_page(window: Window, labels: &[String], totals: &[f64], pace: Option<f64>) -> Page {
        let store = crate::serve::data::tests::panel_fixture();
        let mut page = super::super::routes::load_page(
            &store.conn,
            super::super::routes::Params { window: Some(window), tool: None },
            crate::serve::data::tests::NOW,
            &chrono::Local,
            None,
        )
        .unwrap();
        let spend = Spend {
            by_month: window == Window::All,
            tools: vec!["codex".into()],
            periods: labels
                .iter()
                .zip(totals)
                .map(|(l, c)| crate::serve::data::SpendPeriod { label: l.clone(), cells: vec![(Some(*c), 0)] })
                .collect(),
            current: pace.map(|covered| crate::serve::data::MonthSoFar { days: 31.0, elapsed: covered, covered: vec![covered] }),
        };
        page.spend_totals = spend.totals();
        page.spend = spend.clone();
        page.spend_context = spend;
        page
    }

    const WEEKS: [&str; 12] = [
        "30 Sep", "7 Oct", "14 Oct", "21 Oct", "28 Oct", "4 Nov", "11 Nov", "18 Nov", "25 Nov",
        "2 Dec", "9 Dec", "16 Dec",
    ];
    const WEEK_TOTALS: [f64; 12] = [
        86.0, 187.0, 1458.0, 844.0, 749.0, 1108.0, 2555.0, 3054.0, 2755.0, 2706.0, 3187.0, 2494.0,
    ];

    fn weeks() -> Vec<String> {
        WEEKS.iter().map(|w| format!("from {w}")).collect()
    }

    #[test]
    fn weekly_cost_labels_never_collide() {
        for window in [Window::TwelveWeeks, Window::OneWeek] {
            let chart = spend_chart(&cost_page(window, &weeks(), &WEEK_TOTALS, None));
            for (width, texts, _) in plots(&chart) {
                let find = |w: &str| texts.iter().find(|t| t.4 == w);
                // The latest date stays; its neighbour goes when they would meet.
                let last = find("16 Dec").expect("the latest week is dated");
                assert!(
                    find("9 Dec").is_none_or(|t| !hit(t, last)),
                    "{width}: 9 Dec is drawn on 16 Dec"
                );
                assert!(find("$3,187").is_some(), "{width}: highest week has no value");
                assert!(find("$2,494").is_some(), "{width}: latest week has no value");
            }
            assert_clear("12 weeks", &chart);
        }
    }

    /// Shapes that press hardest on the values: level columns, a peak beside
    /// the newest, six-figure totals, a projection above or below its peers.
    #[test]
    fn cost_labels_stay_clear_for_every_count_and_shape() {
        let months = [
            "Jan 2026", "Feb 2026", "Mar 2026", "Apr 2026", "May 2026", "Jun 2026", "Jul 2026",
            "Aug 2026", "Sep 2026", "Oct 2026", "Nov 2026", "Dec 2026",
        ]
        .map(str::to_owned);
        type Shape = fn(usize, usize) -> f64;
        let shapes: [(&str, Shape); 7] = [
            ("level", |_, _| 3187.0),
            ("rising", |i, _| 100.0 + 900.0 * i as f64),
            ("falling", |i, n| 100.0 + 900.0 * (n - i) as f64),
            ("peak before the last", |i, n| if i + 2 == n { 3187.0 } else { 3170.0 }),
            ("zigzag", |i, _| if i % 2 == 0 { 2999.0 } else { 40.0 }),
            ("six figures", |i, _| 123_456.0 + 7.0 * i as f64),
            ("only the last", |i, n| if i + 1 == n { 1234.0 } else { 0.0 }),
        ];
        for (name, shape) in shapes {
            for n in 1..=12 {
                let totals: Vec<f64> = (0..n).map(|i| shape(i, n)).collect();
                let (last, top) = (totals[n - 1], totals.iter().copied().fold(0.0, f64::max));
                let weekly = cost_page(Window::TwelveWeeks, &weeks()[12 - n..], &totals, None);
                let mut pages = vec![(weekly, last)];
                for covered in [2.0, 23.0, 30.5] {
                    let page = cost_page(Window::All, &months[12 - n..], &totals, Some(covered));
                    pages.push((page, last * 31.0 / covered));
                }
                for (page, latest) in pages {
                    let chart = spend_chart(&page);
                    let name = format!("{name}, {n} columns");
                    assert_clear(&name, &chart);
                    let drawn = plots(&chart);
                    assert_eq!(drawn.len(), PLOT_SIZES.len());
                    for (width, texts, _) in drawn {
                        for v in [latest, top] {
                            let label = fmt_usd_whole(v);
                            // The month so far may give way to its projection.
                            if v == last && latest > last {
                                continue;
                            }
                            assert!(texts.iter().any(|t| t.4 == label), "{name} {width}: no {label}");
                        }
                    }
                }
            }
        }
    }

    /// Exactly one drawing is on show in every band of widths, and in print.
    #[test]
    fn every_plot_size_has_a_rule_that_shows_it() {
        for size in &PLOT_SIZES[1..] {
            assert!(CSS.contains(&format!(".plot.{} {{\n    display: block;", size.class)));
        }
    }

    #[test]
    fn number_formats() {
        assert_eq!(fmt_int(0), "0");
        assert_eq!(fmt_int(999), "999");
        assert_eq!(fmt_int(1000), "1,000");
        assert_eq!(fmt_int(1234567), "1,234,567");
        assert_eq!(fmt_int(-1234), "-1,234");
        assert_eq!(fmt_usd(Some(1.005), 0), "$1.00");
        assert_eq!(fmt_usd(Some(2.5), 3), "$2.50*");
        assert_eq!(fmt_usd(None, 3), "-");
        assert_eq!(fmt_usd_whole(11930.4), "$11,930");
    }

    #[test]
    fn escapes() {
        assert_eq!(esc("a<b>&\"c'"), "a&lt;b&gt;&amp;&quot;c&#39;");
    }
}
