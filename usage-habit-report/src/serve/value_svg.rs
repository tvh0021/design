//! Figures for the subscription value page: offline inline SVG with zero
//! `url(...)` references, pure-CSS radio tabs, and tool-hue color encoding.

use super::html::{display_tool, esc, fmt_usd_whole, mono_width, nice_step};
use super::value_html::ValuePage;
use crate::value::{self, DRIFT_MIN_RUNS, ToolValue, WindowEstimate, dollars};
use std::fmt::Write;

/// Maximum unit blocks drawn per tool; larger multiples remain in the label.
const MAX_BLOCKS: f64 = 60.0;
/// Default visual grid slots (20 pairs of 2 blocks = 40× scale).
const DEFAULT_SLOTS: usize = 40;
/// Panels `dashboard.css` has pure-CSS radio-tab rules for.
const TABS: usize = 8;

/// Append a single rounded rectangle subpath (zero `<rect>` tags, used for the
/// subtle background slot grid so filled blocks stay bounded under `MAX_BLOCKS`).
fn push_rrect_path(out: &mut String, x: f64, y: f64, w: f64, h: f64, r: f64) {
    let r = r.min(w / 2.0).min(h / 2.0);
    let _ = write!(
        out,
        "M{:.1} {y:.1}h{:.1}a{r:.1} {r:.1} 0 0 1 {r:.1} {r:.1}v{:.1}a{r:.1} {r:.1} 0 0 1 -{r:.1} {r:.1}h-{:.1}a{r:.1} {r:.1} 0 0 1 -{r:.1} -{r:.1}v-{:.1}a{r:.1} {r:.1} 0 0 1 {r:.1} -{r:.1}z",
        x + r,
        w - 2.0 * r,
        h - 2.0 * r,
        w - 2.0 * r,
        h - 2.0 * r,
    );
}

fn window_capacity_chip(p: &ValuePage, w: Option<&WindowEstimate>) -> Option<String> {
    let w = w?;
    match (&w.per_window, &w.lower_bound) {
        (Some(c), _) => Some(p.usd(c.estimated_cost_usd)),
        (None, Some(b)) => Some(format!("&ge; {}", p.usd(b.estimated_cost_usd))),
        (None, None) => None,
    }
}

/// Full-width horizontal unit-block comparison across paced tools, sorted by
/// list-price multiple descending. Each colored block represents one month at
/// that tool's time-weighted list price.
pub(super) fn value_squares(p: &ValuePage) -> String {
    let r = &p.report;
    let mut plans: Vec<_> = r
        .tools
        .iter()
        .filter_map(|t| {
            let pace = value::paced(t)?;
            let price = pace.price_usd?;
            let cost = pace.monthly_cost_usd?.max(0.0);
            let times = pace.multiple.unwrap_or(cost / price);
            Some((t, price, cost, times, pace))
        })
        .collect();
    if plans.is_empty() {
        return String::new();
    }
    plans.sort_by(|a, b| b.3.total_cmp(&a.3));

    let most = plans
        .iter()
        .map(|(_, _, _, times, _)| times.clamp(1.0, MAX_BLOCKS))
        .fold(0.0, f64::max);
    // Even number of slots (pairs of 2 vertically stacked blocks), at least 40.
    let slots = ((most.ceil() as usize).max(DEFAULT_SLOTS) + 1) / 2 * 2;
    let slots = slots.min(MAX_BLOCKS as usize);
    let pairs = (slots / 2).max(1);
    let svg_w = 636.0;
    let svg_h = 64.0;
    let gap = 4.0;
    let cell_w = ((svg_w - (pairs - 1) as f64 * gap) / pairs as f64).max(4.0);
    let cell_h = 30.0;
    let step_x = cell_w + gap;

    let mut out = format!(
        "<div class=\"value-subhead\"><h2>What each plan buys</h2>\
        <p>Each colored block represents one month at that tool's list price, {}. Read pairs from left to right, top to bottom.</p></div>\
        <div class=\"buy-list\">",
        if p.audience.is_public() {
            "with each plan counted in whole months"
        } else {
            "weighted by active days"
        }
    );

    for (t, price, cost, times, pace) in &plans {
        let drawn = times.clamp(0.0, MAX_BLOCKS);
        let mult_note = if *times > MAX_BLOCKS {
            format!("{times:.1}x the price, {MAX_BLOCKS:.0} drawn")
        } else {
            format!("{times:.1}x the price")
        };
        let paid_sub = pace
            .paid_usd
            .filter(|paid| (paid - price).abs() >= 0.005)
            .map(|paid| format!(" &middot; {} paid", p.usd(Some(paid))))
            .unwrap_or_default();
        let short_sub = (pace.days < r.pace_days as f64 - 0.5)
            .then(|| {
                // The exact length would date the tool's first request.
                if p.audience.is_public() {
                    format!(" &middot; under {}d", r.pace_days)
                } else {
                    format!(" &middot; {:.0}d", pace.days)
                }
            })
            .unwrap_or_default();

        let mut bg_path = String::new();
        let mut rects = String::new();
        let mut sheen = String::new();
        for j in 0..slots {
            let col = j / 2;
            let row = j % 2; // 0 = top, 1 = bottom (reads top-to-bottom within each pair)
            let x = col as f64 * step_x;
            let y = if row == 0 { 0.0 } else { cell_h + gap };
            push_rrect_path(&mut bg_path, x, y, cell_w, cell_h, 3.0);
            let frac = (drawn - j as f64).clamp(0.0, 1.0);
            if frac > 0.02 {
                let fw = (cell_w * frac).max(2.0);
                let rx = 3.0f64.min(fw / 2.0);
                let _ = write!(
                    rects,
                    "<rect x=\"{x:.1}\" y=\"{y:.1}\" width=\"{fw:.1}\" height=\"{cell_h:.1}\" rx=\"{rx:.1}\" fill=\"currentColor\"/>"
                );
                if fw > 6.0 {
                    let _ = write!(
                        sheen,
                        "M{:.1} {:.1}h{:.1}",
                        x + 2.0,
                        y + 1.2,
                        (fw - 4.0).max(1.0)
                    );
                }
            }
        }
        let sheen_el = if sheen.is_empty() {
            String::new()
        } else {
            format!("<path d=\"{sheen}\" stroke=\"white\" stroke-opacity=\".16\" stroke-width=\"1.5\" fill=\"none\"/>")
        };

        let mut win_parts = Vec::new();
        if let Some(s) = window_capacity_chip(p, value::main_window(t, "session")) {
            win_parts.push(format!("5 hr {s}"));
        }
        if let Some(w) = window_capacity_chip(p, value::main_window(t, "weekly")) {
            win_parts.push(format!("Week {w}"));
        }
        let win_line = win_parts.join(" &middot; ");

        let aria = format!(
            "{}: {} monthly list buys {} at API prices ({mult_note})",
            display_tool(&t.tool),
            p.usd(Some(*price)),
            p.usd(Some(*cost))
        );
        let title_id = format!("sq-{}-t", esc(&t.tool));
        let _ = write!(
            out,
            "<div class=\"buy\" data-tool=\"{tool}\">\
            <div><h3>{name}</h3><b class=\"mult\">{times:.1}&times;</b><small>{list} monthly list{paid_sub}{short_sub}</small></div>\
            <svg viewBox=\"0 0 {svg_w:.0} {svg_h:.0}\" role=\"img\" aria-labelledby=\"{title_id}\">\
            <title id=\"{title_id}\">{aria}</title>\
            <path d=\"{bg_path}\" fill=\"var(--wash)\"/>{rects}{sheen_el}</svg>\
            <div class=\"money\"><small>Monthly API value</small><b>{cost}</b><small>{win_line}</small></div>\
            </div>",
            tool = esc(&t.tool),
            name = esc(display_tool(&t.tool)),
            list = p.usd(Some(*price)),
            cost = p.usd(Some(*cost)),
            aria = esc(&aria),
        );
    }
    out.push_str("</div>");
    out
}

/// A window's id within its tool: its length, then its place among the
/// tool's windows when another plan's window of that length comes first.
fn window_key(t: &ToolValue, w: &WindowEstimate) -> String {
    let i = t
        .windows
        .iter()
        .position(|x| std::ptr::eq(x, w))
        .unwrap_or(0);
    if t.windows[..i]
        .iter()
        .any(|x| x.window == w.window && x.pool == w.pool)
    {
        format!("{}-{i}", w.window)
    } else {
        w.window.clone()
    }
}

/// One window of a toggled figure: the window, its name, and for
/// [`drift_chart`] the sentence that reads its drift.
pub(super) struct WindowPanel<'a> {
    pub window: &'a WindowEstimate,
    pub name: String,
    pub sentence: Option<String>,
}

/// Compact radio tab label: if all tabs in the figure share the same plan
/// prefix ("Claude Team, premium seat, 5 hr"), strip that common prefix so
/// tabs read crisply as "5 hr" and "Weekly".
fn strip_common_prefix(panels: &[(&WindowPanel, String)]) -> (Option<String>, Vec<String>) {
    let names: Vec<String> = panels
        .iter()
        .map(|(p, _)| super::value_html::capitalised(&p.name))
        .collect();
    if names.len() <= 1 {
        return (None, names);
    }
    let prefixes: Vec<Option<(&str, &str)>> = names.iter().map(|n| n.rsplit_once(", ")).collect();
    if let Some((first_pre, _)) = prefixes.first().and_then(|x| *x)
        && prefixes
            .iter()
            .all(|x| x.is_some_and(|(pre, _)| pre == first_pre))
    {
        let stripped = prefixes
            .into_iter()
            .map(|x| super::value_html::capitalised(x.unwrap().1))
            .collect();
        return (Some(first_pre.to_owned()), stripped);
    }
    (None, names)
}

/// What one full window held each month, twice: at that month's own prices
/// (solid, in the tool's hue) and at one reference model's prices (dashed,
/// muted), so a change in prices reads apart from a change in the limit.
pub(super) fn drift_chart(t: &ToolValue, panels: &[WindowPanel]) -> String {
    let drawn: Vec<_> = panels
        .iter()
        .filter_map(|p| Some((p, drift_svg(t, p.window, &p.name)?)))
        .collect();
    if drawn.is_empty() {
        return String::new();
    }
    // The two lines are named at their right ends, so the caption only has
    // to explain the hollow dots and the breaks, where there are any.
    fn charted<'a>(p: &WindowPanel<'a>) -> Vec<&'a crate::value::DriftPoint> {
        p.window
            .drift
            .iter()
            .filter(|d| d.per_window.estimated_cost_usd.is_some())
            .collect()
    }
    let hollow = drawn
        .iter()
        .any(|(p, _)| charted(p).iter().any(|d| d.runs < DRIFT_MIN_RUNS));
    let broken = drawn.iter().any(|(p, _)| {
        charted(p)
            .windows(2)
            .any(|w| !months_adjoin(&w[0].month, &w[1].month))
    });
    let mut key = String::new();
    if hollow {
        let _ = write!(
            key,
            "Hollow dots mark months with fewer than {DRIFT_MIN_RUNS} full windows."
        );
    }
    if broken {
        if !key.is_empty() {
            key.push(' ');
        }
        key.push_str("The line breaks where a month is left out for too few full windows.");
    }
    let drawn = drawn
        .into_iter()
        .map(|(p, svg)| {
            let sentence = p
                .sentence
                .as_ref()
                .map(|s| {
                    let clean = super::value_html::format_iso_months_in_text(&s.replace(" %", "%"));
                    format!("<p class=\"dr-sentence\">{}</p>", esc(&clean))
                })
                .unwrap_or_default();
            (p, format!("{svg}{sentence}"))
        })
        .collect::<Vec<_>>();
    let (common_prefix, _) = strip_common_prefix(&drawn);
    toggled_figure(
        "drift",
        t,
        |w| {
            if w.is_empty() || common_prefix.is_some() {
                "Value of a full window".to_string()
            } else {
                format!("Value of a full {w}window")
            }
        },
        common_prefix.as_deref(),
        &key,
        &drawn,
    )
}

/// A figure of one chart per window. With more than one, pure-CSS radio tabs
/// switch panels without JavaScript. Panels past [`TABS`] render untabbed.
fn toggled_figure(
    class: &str,
    t: &ToolValue,
    heading: impl Fn(&str) -> String,
    subtitle: Option<&str>,
    caption: &str,
    panels: &[(&WindowPanel, String)],
) -> String {
    let tool = esc(&t.tool);
    let (_, tab_labels) = strip_common_prefix(panels);
    let mut inputs = String::new();
    let mut labels = String::new();
    let mut bodies = String::new();
    for (i, ((p, body), tab_label)) in panels.iter().zip(&tab_labels).enumerate() {
        if i >= TABS {
            let _ = write!(
                bodies,
                "<div class=\"panel-more\"><h4>{}</h4>{body}</div>",
                esc(&super::value_html::capitalised(&p.name))
            );
            continue;
        }
        let id = format!("{class}-{tool}-{}", window_key(t, p.window));
        if panels.len() > 1 {
            let _ = write!(
                inputs,
                "<input type=\"radio\" class=\"sr\" name=\"{class}-{tool}\" id=\"{id}\"{}>",
                if i == 0 { " checked" } else { "" }
            );
            let _ = write!(labels, "<label for=\"{id}\">{}</label>", esc(tab_label));
        }
        let _ = write!(bodies, "<div class=\"panel\">{body}</div>");
    }
    let toggle = if labels.is_empty() {
        String::new()
    } else {
        format!("<div class=\"toggle\">{labels}</div>")
    };
    let heading = match panels {
        [(p, _)] => heading(&format!("{} ", esc(&p.name))),
        _ => heading(""),
    };
    let sub_label = match (subtitle, panels) {
        (Some(sub), _) => format!("<p class=\"note\">{}</p>", esc(sub)),
        (None, [(p, _)]) if p.name.contains(", ") => {
            format!("<p class=\"note\">{}</p>", esc(&super::value_html::capitalised(&p.name)))
        }
        _ => String::new(),
    };
    format!(
        "<figure class=\"chart-fig toggled {class}\" data-tool=\"{tool}\">{inputs}\
        <figcaption><h3>{heading}</h3>{sub_label}{toggle}</figcaption>\
        {bodies}{note}</figure>",
        note = if caption.is_empty() {
            String::new()
        } else {
            format!("<p class=\"note\">{caption}</p>")
        }
    )
}

/// Monthly drift SVGs (`560 × 250` desktop `.value-wide`, `360 × 236` mobile
/// `.value-narrow`) with Y-axis gridlines, translucent area, dashed reference
/// baseline, non-overlapping dollar labels, and each line named in a gutter
/// at its right end.
/// Whether month keys ("2026-07", "2026-08") are one month apart. Keys that
/// do not parse count as adjoining, so nothing is broken on a guess.
fn months_adjoin(a: &str, b: &str) -> bool {
    let index = |k: &str| {
        let (y, m) = k.split_once('-')?;
        Some(y.parse::<i64>().ok()? * 12 + m.parse::<i64>().ok()?)
    };
    match (index(a), index(b)) {
        (Some(a), Some(b)) => b - a == 1,
        _ => true,
    }
}

fn drift_svg(t: &ToolValue, w: &WindowEstimate, window: &str) -> Option<String> {
    let wide = drift_svg_sized(t, w, window, true)?;
    let narrow = drift_svg_sized(t, w, window, false)?;
    Some(format!("{wide}{narrow}"))
}

fn drift_svg_sized(t: &ToolValue, w: &WindowEstimate, window: &str, wide: bool) -> Option<String> {
    let points: Vec<_> = w
        .drift
        .iter()
        .filter_map(|d| Some((d, d.per_window.estimated_cost_usd?)))
        .collect();
    if points.len() < 2 {
        return None;
    }
    let reference = t.reference_model.as_deref();
    let peak = points
        .iter()
        .flat_map(|(d, own)| [Some(*own), d.per_window.reference_cost_usd])
        .flatten()
        .fold(0.0, f64::max);
    if peak <= 0.0 {
        return None;
    }

    let step = nice_step(peak, 4);
    let axis_max = step * 4.0;
    let (vw, vh, grid_x0, grid_x1, y_label_x, x0, x1, y_top, y_base, x_label_y, dot_r) = if wide {
        (560.0, 250.0, 64.0, 420.0, 58.0, 84.0, 406.0, 42.0, 212.0, 236.0, 5.0)
    } else {
        (360.0, 236.0, 48.0, 242.0, 44.0, 62.0, 232.0, 34.0, 198.0, 224.0, 4.5)
    };
    // Gutter right of the plot for the two line labels.
    let (label_x, label_chars) = if wide { (428.0, 18) } else { (249.0, 15) };
    let plot_h = y_base - y_top;
    let n = points.len();
    let x = |i: usize| x0 + i as f64 * (x1 - x0) / (n - 1) as f64;
    let y = |v: f64| y_base - plot_h * v.max(0.0) / axis_max;

    let mut body = String::new();
    for j in 0..=4 {
        let v = step * j as f64;
        let gy = y(v);
        let _ = write!(
            body,
            "<path d=\"M{grid_x0:.0} {gy:.1}L{grid_x1:.0} {gy:.1}\" class=\"grid\"/>\
            <text x=\"{y_label_x:.0}\" y=\"{:.1}\" text-anchor=\"end\">{}</text>",
            gy + 4.5,
            fmt_usd_whole(v)
        );
    }

    // Runs of months with none missing between them: a line across a month
    // that is left out would draw a value for it.
    let mut spans: Vec<(usize, usize)> = Vec::new();
    for i in 0..n {
        match spans.last_mut() {
            Some(s) if months_adjoin(&points[i - 1].0.month, &points[i].0.month) => s.1 = i,
            _ => spans.push((i, i)),
        }
    }
    let pts = |a: usize, b: usize, of: &dyn Fn(usize) -> Option<f64>| -> String {
        (a..=b)
            .filter_map(|i| Some(format!("{:.1},{:.1}", x(i), y(of(i)?))))
            .collect::<Vec<_>>()
            .join(" ")
    };
    let own = |i: usize| Some(points[i].1);
    let refc = |i: usize| points[i].0.per_window.reference_cost_usd;
    for &(a, b) in spans.iter().filter(|(a, b)| b > a) {
        let _ = write!(
            body,
            "<polygon class=\"dr-area\" points=\"{:.1},{y_base:.1} {} {:.1},{y_base:.1}\"/>",
            x(a),
            pts(a, b, &own),
            x(b)
        );
    }
    if reference.is_some() {
        for &(a, b) in &spans {
            let ref_pts = pts(a, b, &refc);
            if ref_pts.contains(' ') {
                let _ = write!(body, "<polyline class=\"dr-ref\" points=\"{ref_pts}\"/>");
            }
        }
    }
    for &(a, b) in spans.iter().filter(|(a, b)| b > a) {
        let _ = write!(body, "<polyline class=\"dr-own\" points=\"{}\"/>", pts(a, b, &own));
    }

    // Months are labelled in even steps back from the newest, wide enough for
    // the longest value; the first month keeps its label and its neighbour goes.
    let widest = points
        .iter()
        .map(|(_, own)| mono_width(&dollars(*own), if wide { 12.5 } else { 12.0 }))
        .fold(mono_width("May", 12.5), f64::max);
    let stride = ((widest + 4.0) / (x(1) - x(0))).ceil().max(1.0) as usize;
    let mut desc = Vec::new();
    for (i, (d, own)) in points.iter().enumerate() {
        let (cx, cy) = (x(i), y(*own));
        let month = month_abbr(&d.month);
        let refc = d
            .per_window
            .reference_cost_usd
            .filter(|_| reference.is_some());
        let mut tip = format!(
            "{month}: {} at its own prices, from {} full window{}",
            dollars(*own),
            d.runs,
            if d.runs == 1 { "" } else { "s" }
        );
        if let (Some(r), Some(m)) = (refc, reference) {
            let _ = write!(tip, ", {} at {m} prices", dollars(r));
        }
        let hollow = if d.runs < DRIFT_MIN_RUNS {
            " hollow"
        } else {
            ""
        };
        let _ = write!(
            body,
            "<g><title>{}</title><circle class=\"dr-dot{hollow}\" cx=\"{cx:.1}\" cy=\"{cy:.1}\" r=\"{dot_r:.1}\"/>",
            esc(&tip)
        );
        let show_label = i == 0 || (i >= stride && (n - 1 - i) % stride == 0) || i == n - 1;
        if show_label {
            // Place the actual-price label close to the actual dot, staying clear
            // of the dashed reference line when reference is close above.
            let label_y = match refc {
                Some(r) => {
                    let ry = y(r);
                    if ry < cy && (cy - ry) < 42.0 {
                        if cy + 20.0 < y_base - 4.0 {
                            cy + 20.0
                        } else {
                            (ry - 12.0).max(16.0)
                        }
                    } else {
                        (cy - 13.0).max(16.0)
                    }
                }
                None => (cy - 13.0).max(16.0),
            };
            let _ = write!(
                body,
                "<text class=\"num-tone halo\" x=\"{cx:.1}\" y=\"{label_y:.1}\" text-anchor=\"middle\">{}</text>",
                dollars(*own)
            );
        }
        if show_label {
            let _ = write!(
                body,
                "<text x=\"{cx:.1}\" y=\"{x_label_y:.0}\" text-anchor=\"middle\">{}</text>",
                esc(&month)
            );
        }
        body.push_str("</g>");
        desc.push(tip);
    }
    // Direct labels: each line is named where it ends. When the two ends sit
    // close together the labels move apart and keep their order.
    let own_end = y(points[n - 1].1);
    let ref_end = (0..n)
        .rev()
        .find_map(|i| points[i].0.per_window.reference_cost_usd)
        .filter(|_| reference.is_some())
        .map(y);
    let (mut own_y, mut ref_y) = (own_end, ref_end);
    if let Some(r) = ref_y {
        let gap = 34.0;
        if (own_y - r).abs() < gap {
            let mid = (own_y + r) / 2.0;
            let (hi, lo) = (mid - gap / 2.0, mid + gap / 2.0);
            if own_end <= r {
                (own_y, ref_y) = (hi, Some(lo));
            } else {
                (own_y, ref_y) = (lo, Some(hi));
            }
        }
        let floor = y_base - 16.0;
        let ceil = y_top - 14.0;
        let over = (own_y.max(ref_y.unwrap_or(own_y)) - floor).max(0.0);
        let under = (ceil - own_y.min(ref_y.unwrap_or(own_y))).max(0.0);
        own_y += under - over;
        ref_y = ref_y.map(|v| v + under - over);
    }
    let mut end_label = |cls: &str, at: f64, from: f64, lines: [String; 2]| {
        let _ = write!(
            body,
            "<path class=\"dr-lead\" d=\"M{:.1} {from:.1}L{:.1} {:.1}\"/>\
            <text class=\"dr-label{cls}\" x=\"{label_x:.0}\" y=\"{:.1}\"><tspan>{}</tspan><tspan x=\"{label_x:.0}\" dy=\"14\">{}</tspan></text>",
            x1 + dot_r + 2.0,
            label_x - 4.0,
            at,
            at - 2.0,
            esc(&lines[0]),
            esc(&lines[1])
        );
    };
    end_label("", own_y, own_end, ["at each month's".into(), "prices".into()]);
    if let (Some(at), Some(from), Some(m)) = (ref_y, ref_end, reference) {
        end_label(
            " ref",
            at,
            from,
            [
                format!("at {}", short_model_label(m, label_chars - 3)),
                "prices throughout".into(),
            ],
        );
    }

    let cls = if wide { "value-wide" } else { "value-narrow" };
    let id_prefix = if wide { "drift" } else { "drift-m" };
    Some(format!(
        "<svg class=\"{cls}\" viewBox=\"0 0 {vw:.0} {vh:.0}\" role=\"img\" aria-labelledby=\"{id_prefix}-{id}-title {id_prefix}-{id}-desc\">\
        <title id=\"{id_prefix}-{id}-title\">{tool}: est. cost of a full {window} window by month</title>\
        <desc id=\"{id_prefix}-{id}-desc\">{}</desc>{body}</svg>",
        esc(&desc.join("; ")),
        tool = esc(super::value_html::display_tool(&t.tool)),
        window = esc(window),
        id = format!("{}-{}", esc(&t.tool), window_key(t, w)),
    ))
}

/// The tool's monthly multiple of list price as a small bar series, for a
/// chapter with no window chart to show. One bar a month on a shared axis
/// with a line at 1x, where usage is worth exactly the plan's list price;
/// partial months are drawn lighter.
pub(super) fn multiple_bars(t: &ToolValue) -> String {
    let months: Vec<_> = t
        .months
        .iter()
        .filter_map(|m| Some((m, m.multiple.filter(|v| *v >= 0.0)?)))
        .collect();
    let peak = months.iter().map(|m| m.1).fold(0.0, f64::max);
    if months.is_empty() || peak <= 0.0 {
        return String::new();
    }
    let step = nice_step(peak.max(1.0), 3);
    let axis_max = step * 3.0;
    // Drawn twice, as the window charts are: a phone gets its own drawing
    // at its own width, so the text is not a desktop chart scaled down.
    let draw = |wide: bool| {
        let (vw, left, top, plot_h) = if wide {
            (560.0, 52.0, 26.0, 132.0)
        } else {
            (340.0, 46.0, 26.0, 132.0)
        };
        let base = top + plot_h;
        let dx = (vw - left - 8.0) / months.len() as f64;
        let bar_w = (dx * 0.6).min(64.0);
        let y = |v: f64| base - plot_h * v / axis_max;
        // Values and months are named every `n`th bar, counted back from
        // the newest, where every bar's would run into the next.
        let every = |chars: usize| ((chars as f64 * 7.4 + 8.0) / dx).ceil().max(1.0) as usize;
        let widest = months
            .iter()
            .map(|m| format!("{:.1}x", m.1).len())
            .max()
            .unwrap_or(4);
        let (value_every, month_every) = (every(widest), every(3));
        let mut body = String::new();
        for j in 0..=3 {
            let v = step * j as f64;
            let gy = y(v);
            let _ = write!(
                body,
                "<path d=\"M{left:.0} {gy:.1}L{:.0} {gy:.1}\" class=\"grid\"/><text x=\"{:.0}\" y=\"{:.1}\" text-anchor=\"end\">{v:.0}&times;</text>",
                vw - 4.0,
                left - 8.0,
                gy + 4.5,
            );
        }
        let mut desc = Vec::new();
        for (i, (m, v)) in months.iter().enumerate() {
            let mid = left + (i as f64 + 0.5) * dx;
            let month = month_abbr(&m.month);
            let back = months.len() - 1 - i;
            let tip = format!(
                "{month}{}: {v:.1} times the list price",
                if m.complete { "" } else { " (partial month)" }
            );
            let _ = write!(
                body,
                "<g><title>{}</title><rect{} x=\"{:.1}\" y=\"{:.1}\" width=\"{bar_w:.1}\" height=\"{:.1}\" rx=\"2\"/>",
                esc(&tip),
                if m.complete { "" } else { " class=\"partial\"" },
                mid - bar_w / 2.0,
                y(*v),
                (base - y(*v)).max(1.0),
            );
            if back % value_every == 0 {
                let _ = write!(
                    body,
                    "<text class=\"num halo\" x=\"{mid:.1}\" y=\"{:.1}\" text-anchor=\"middle\">{v:.1}&times;</text>",
                    y(*v) - 7.0,
                );
            }
            if back % month_every == 0 {
                let _ = write!(
                    body,
                    "<text x=\"{mid:.1}\" y=\"{:.1}\" text-anchor=\"middle\">{}</text>",
                    base + 20.0,
                    esc(&month)
                );
            }
            body.push_str("</g>");
            desc.push(tip);
        }
        let par = y(1.0);
        let _ = write!(
            body,
            "<path class=\"par\" d=\"M{left:.0} {par:.1}L{:.0} {par:.1}\"/>",
            vw - 4.0
        );
        let tool = esc(&t.tool);
        let (cls, id) = if wide {
            ("value-wide", "mult")
        } else {
            ("value-narrow", "mult-m")
        };
        format!(
            "<svg class=\"mult-bars {cls}\" viewBox=\"0 0 {vw:.0} {:.0}\" role=\"img\" aria-labelledby=\"{id}-{tool}-title {id}-{tool}-desc\">\
            <title id=\"{id}-{tool}-title\">{}: estimated API cost as a multiple of the plan's list price, by month</title>\
            <desc id=\"{id}-{tool}-desc\">{}</desc>{body}</svg>",
            base + 30.0,
            esc(display_tool(&t.tool)),
            esc(&desc.join("; "))
        )
    };
    format!(
        "<figure class=\"chart-fig mult-fig\" data-tool=\"{}\"><figcaption><h3>Monthly value against list price</h3></figcaption>{}{}\
        <p class=\"note\">The dashed line is 1&times;, where a month's usage is worth exactly its list price. Lighter bars are partial months.</p></figure>",
        esc(&t.tool),
        draw(true),
        draw(false),
    )
}

/// "Jun" from "2026-06"; the key itself when it does not parse.
pub(super) fn month_abbr(key: &str) -> String {
    const NAMES: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    key.split_once('-')
        .and_then(|(_, m)| m.parse::<usize>().ok())
        .and_then(|m| NAMES.get(m.checked_sub(1)?))
        .map_or_else(|| key.to_owned(), |n| (*n).to_owned())
}

/// What a full window was worth at list prices, model by model: one row per
/// model that did most of the work in at least `DRIFT_MIN_RUNS` full
/// windows, a dot at the median and a thick range line across lowest to highest.
pub(super) fn model_chart(t: &ToolValue, panels: &[WindowPanel]) -> String {
    let drawn: Vec<_> = panels
        .iter()
        .filter_map(|p| Some((p, model_svg(t, p.window, &p.name)?)))
        .collect();
    if drawn.is_empty() {
        return String::new();
    }
    // The public page carries no range: see `drop_habit_detail`.
    let ranged = panels
        .iter()
        .flat_map(|p| &p.window.by_model)
        .any(|m| m.max_cost_usd > m.min_cost_usd);
    toggled_figure(
        "model-windows",
        t,
        |_| "Full windows by main model".to_string(),
        None,
        if ranged {
            "Lines span the lowest to highest estimate. The dot marks the median; the final number counts full windows."
        } else {
            "The dot marks the median; the final number counts full windows."
        },
        &drawn,
    )
}

fn short_model_label(name: &str, max_chars: usize) -> String {
    if name.chars().count() <= max_chars {
        name.to_owned()
    } else {
        let mut s: String = name.chars().take(max_chars.saturating_sub(2)).collect();
        s.push('…');
        s
    }
}

/// Horizontal range-and-median plots (`560 × height` desktop `.value-wide`,
/// `360 × height` mobile `.value-narrow`).
fn model_svg(t: &ToolValue, w: &WindowEstimate, window: &str) -> Option<String> {
    let wide = model_svg_sized(t, w, window, true)?;
    let narrow = model_svg_sized(t, w, window, false)?;
    Some(format!("{wide}{narrow}"))
}

fn model_svg_sized(t: &ToolValue, w: &WindowEstimate, window: &str, wide: bool) -> Option<String> {
    let mut rows: Vec<_> = w
        .by_model
        .iter()
        .filter(|m| m.windows >= DRIFT_MIN_RUNS)
        .collect();
    if rows.len() < 2 {
        return None;
    }
    rows.sort_by(|a, b| b.median_cost_usd.total_cmp(&a.median_cost_usd));
    let peak = rows.iter().map(|m| m.max_cost_usd).fold(0.0, f64::max);
    if peak <= 0.0 {
        return None;
    }

    let (vw, plot_x0, plot_w, ticks, row_h, min_h, right_x, max_chars, dot_r) = if wide {
        (560.0, 176.0, 260.0, 4usize, 46.0, 112.0, 556.0, 20usize, 6.0)
    } else {
        (360.0, 130.0, 136.0, 2usize, 38.0, 96.0, 358.0, 16usize, 5.5)
    };
    let step = nice_step(peak, ticks);
    let axis_max = step * ticks as f64;
    let plot_h = (rows.len() as f64 * row_h).max(min_h);
    let top = 28.0;
    let x = |v: f64| plot_x0 + plot_w * v.max(0.0) / axis_max;

    let mut body = String::new();
    for j in 0..=ticks {
        let gx = plot_x0 + j as f64 * (plot_w / ticks as f64);
        let anchor = if !wide && j == ticks { "end" } else { "middle" };
        let _ = write!(
            body,
            "<path d=\"M{gx:.1} {top:.0}L{gx:.1} {:.1}\" class=\"grid\"/>\
            <text x=\"{gx:.1}\" y=\"17\" text-anchor=\"{anchor}\">{}</text>",
            top + plot_h - 4.0,
            fmt_usd_whole(step * j as f64)
        );
    }
    let _ = write!(
        body,
        "<text x=\"{right_x:.0}\" y=\"17\" text-anchor=\"end\">Median &middot; n</text>"
    );

    let row_step = plot_h / rows.len() as f64;
    let mut desc = Vec::new();
    for (i, m) in rows.iter().enumerate() {
        let mid = top + (i as f64 + 0.5) * row_step;
        let ranged = m.max_cost_usd > m.min_cost_usd;
        let mut tip = format!(
            "{}: {} a full {window} window (median of {})",
            m.model,
            dollars(m.median_cost_usd),
            m.windows,
        );
        if ranged {
            let _ = write!(
                tip,
                ", {} to {}",
                dollars(m.min_cost_usd),
                dollars(m.max_cost_usd)
            );
        }
        let x_lo = x(m.min_cost_usd);
        let x_hi = x(m.max_cost_usd).max(x_lo + 1.0);
        let x_med = x(m.median_cost_usd);
        let range = if ranged {
            format!("<path class=\"mw-range\" d=\"M{x_lo:.1} {mid:.1}H{x_hi:.1}\"/>")
        } else {
            String::new()
        };
        let _ = write!(
            body,
            "<g><title>{}</title>\
            <text class=\"num\" x=\"2\" y=\"{:.1}\" text-anchor=\"start\">{}</text>\
            {range}\
            <circle class=\"mw-dot\" cx=\"{x_med:.1}\" cy=\"{mid:.1}\" r=\"{dot_r:.1}\"/>\
            <text class=\"num\" x=\"{right_x:.0}\" y=\"{:.1}\" text-anchor=\"end\">{} &middot; {}</text></g>",
            esc(&tip),
            mid + 4.5,
            esc(&short_model_label(&m.model, max_chars)),
            mid + 4.5,
            dollars(m.median_cost_usd),
            m.windows
        );
        desc.push(tip);
    }
    let height = top + plot_h + 6.0;
    let cls = if wide { "value-wide" } else { "value-narrow" };
    let id_prefix = if wide { "mw" } else { "mw-m" };
    Some(format!(
        "<svg class=\"{cls}\" viewBox=\"0 0 {vw:.0} {height:.0}\" role=\"img\" aria-labelledby=\"{id_prefix}-{id}-title {id_prefix}-{id}-desc\">\
        <title id=\"{id_prefix}-{id}-title\">{tool}: est. cost of a full {window} window by main model</title>\
        <desc id=\"{id_prefix}-{id}-desc\">{}</desc>{body}</svg>",
        esc(&desc.join("; ")),
        tool = esc(super::value_html::display_tool(&t.tool)),
        window = esc(window),
        id = format!("{}-{}", esc(&t.tool), window_key(t, w)),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::value::ModelWindow;

    #[test]
    fn drift_labels_never_collide_for_any_number_of_months() {
        for n in 2..=14usize {
            let w = WindowEstimate {
                window: "weekly".into(),
                drift: (0..n)
                    .map(|i| crate::value::DriftPoint {
                        month: format!("{}-{:02}", 2025 + i / 12, i % 12 + 1),
                        runs: 5,
                        per_window: crate::value::Capacity {
                            estimated_cost_usd: Some(12_000.0 + i as f64),
                            ..Default::default()
                        },
                        main_model: None,
                        main_model_share: None,
                    })
                    .collect(),
                ..Default::default()
            };
            let t = ToolValue { tool: "codex".into(), ..Default::default() };
            for (wide, font) in [(true, 12.5), (false, 12.0)] {
                let svg = drift_svg_sized(&t, &w, "weekly", wide).unwrap();
                let spans: Vec<(f64, f64)> = svg
                    .split("<text class=\"num-tone halo\" x=\"")
                    .skip(1)
                    .map(|s| {
                        let x: f64 = s.split('"').next().unwrap().parse().unwrap();
                        let label = s.split_once('>').unwrap().1.split('<').next().unwrap();
                        let half = label.chars().count() as f64 * font * 0.3;
                        (x - half, x + half)
                    })
                    .collect();
                assert!(spans.len() >= 2, "{n} months: first and newest are labelled");
                assert!(spans.windows(2).all(|p| p[0].1 < p[1].0), "{n} months: {spans:?}");
            }
        }
    }

    #[test]
    fn every_tab_of_a_two_plan_tool_shows_its_panel_and_plan_names_are_escaped() {
        let mw = |m: &str| ModelWindow {
            model: m.into(),
            windows: 3,
            median_cost_usd: 2.0,
            min_cost_usd: 1.0,
            max_cost_usd: 3.0,
        };
        let w = |plan: &str, window: &str| WindowEstimate {
            plan: plan.into(),
            window: window.into(),
            window_hours: 5,
            by_model: vec![mw("a"), mw("b")],
            ..Default::default()
        };
        let t = ToolValue {
            tool: "codex".into(),
            windows: vec![
                w("<Plus>", "session"),
                w("<Plus>", "weekly"),
                w("Pro", "session"),
                w("Pro", "weekly"),
            ],
            ..Default::default()
        };
        let panels: Vec<WindowPanel> = t
            .windows
            .iter()
            .map(|w| WindowPanel {
                window: w,
                name: format!("{}, {}", w.plan, w.window),
                sentence: None,
            })
            .collect();
        let html = model_chart(&t, &panels);
        assert!(!html.contains("<Plus>"), "{html}");
        assert!(html.contains(
            "<title id=\"mw-codex-session-title\">Codex: est. cost of a full &lt;Plus&gt;, session window"
        ));
        let ids: std::collections::BTreeSet<&str> = html
            .split("<input type=\"radio\"")
            .skip(1)
            .filter_map(|i| i.split("id=\"").nth(1)?.split('"').next())
            .collect();
        assert_eq!(ids.len(), 4, "{ids:?}");
        assert_eq!(html.matches("panel-more").count(), 0);
        assert_eq!(html.matches("<div class=\"panel\">").count(), 4);
        let css = super::super::html::CSS;
        for n in 1..=ids.len() {
            for rule in [
                format!(
                    "input:nth-of-type({n}):checked ~ figcaption .toggle label:nth-of-type({n})"
                ),
                format!(
                    "input:nth-of-type({n}):focus-visible ~ figcaption .toggle label:nth-of-type({n})"
                ),
            ] {
                assert!(css.contains(&rule), "{rule}");
            }
            if n > 1 {
                let show = format!("input:nth-of-type({n}):checked ~ .panel:nth-of-type({n})");
                assert!(css.contains(&show), "{show}");
            }
        }
    }

    #[test]
    fn panels_past_the_tab_rules_are_shown_untabbed() {
        let w = |n: usize| WindowEstimate {
            plan: format!("Plan {n}"),
            window: "session".into(),
            window_hours: 5,
            ..Default::default()
        };
        let t = ToolValue {
            tool: "codex".into(),
            windows: (1..=10).map(w).collect(),
            ..Default::default()
        };
        let made: Vec<WindowPanel> = t
            .windows
            .iter()
            .map(|w| WindowPanel {
                window: w,
                name: w.plan.clone(),
                sentence: None,
            })
            .collect();
        let panels: Vec<_> = made
            .iter()
            .map(|p| (p, format!("<svg>{}</svg>", p.name)))
            .collect();
        let html = toggled_figure("x", &t, |_| String::new(), None, "", &panels);
        assert_eq!(html.matches("<input type=\"radio\"").count(), TABS);
        assert_eq!(html.matches("<label ").count(), TABS);
        assert_eq!(html.matches("<div class=\"panel\">").count(), TABS);
        assert!(html.contains("<div class=\"panel-more\"><h4>Plan 9</h4><svg>Plan 9</svg></div>"));
        assert!(html.contains("<h4>Plan 10</h4>"));
        let css = super::super::html::CSS;
        assert!(css.contains(&format!(
            "input:nth-of-type({TABS}):checked ~ .panel:nth-of-type({TABS})"
        )));
        assert!(!css.contains(&format!("nth-of-type({})", TABS + 1)));
        assert!(!css.contains(".toggled .panel-more"));
    }

    /// The two drift lines are named where they end, in order and apart,
    /// and the legend sentence that used to explain them is gone.
    #[test]
    fn drift_lines_are_labelled_at_their_right_ends() {
        let point = |month: &str, own: f64, reference: f64| crate::value::DriftPoint {
            month: month.into(),
            runs: 4,
            per_window: crate::value::Capacity {
                tokens: 1e6,
                estimated_cost_usd: Some(own),
                reference_cost_usd: Some(reference),
                ..Default::default()
            },
            main_model: None,
            main_model_share: None,
        };
        let t = ToolValue {
            tool: "claude-code".into(),
            reference_model: Some("claude-opus-5-5-with-a-long-name".into()),
            windows: vec![WindowEstimate {
                window: "session".into(),
                window_hours: 5,
                drift: vec![
                    point("2026-09", 40.0, 44.0),
                    point("2026-10", 62.0, 50.0),
                    point("2026-11", 80.0, 78.0),
                ],
                ..Default::default()
            }],
            ..Default::default()
        };
        let panels = [WindowPanel {
            window: &t.windows[0],
            name: "5 hr".into(),
            sentence: None,
        }];
        let html = drift_chart(&t, &panels);
        println!("{html}");
        assert_eq!(html.matches("at each month&#39;s").count(), 2, "wide and narrow");
        assert_eq!(html.matches("prices throughout").count(), 2);
        assert!(html.contains("<tspan>at claude-opus-5…</tspan>"));
        assert!(!html.contains("Solid line") && !html.contains("Dashes use"));
        // Every month here has enough windows and none is missing, so the
        // caption has nothing to explain.
        assert!(!html.contains("Hollow dots") && !html.contains("line breaks"));
        assert_eq!(html.matches("<polyline class=\"dr-own\"").count(), 2);
        // A thin month is hollow, and a missing one breaks the line.
        let mut gapped = t.clone();
        gapped.windows[0].drift[1].month = "2026-07".into();
        gapped.windows[0].drift[0].month = "2026-06".into();
        gapped.windows[0].drift[0].runs = 1;
        let panels = [WindowPanel {
            window: &gapped.windows[0],
            name: "5 hr".into(),
            sentence: None,
        }];
        let broken = drift_chart(&gapped, &panels);
        assert!(broken.contains("Hollow dots mark months with fewer than"));
        assert!(broken.contains("The line breaks where a month is left out"));
        // June to July is drawn; July to November is not.
        assert_eq!(broken.matches("<polyline class=\"dr-own\"").count(), 2);
        assert_eq!(broken.matches("<polyline class=\"dr-ref\"").count(), 2);
        let line = broken.split("<polyline class=\"dr-own\" points=\"").nth(1).unwrap();
        assert_eq!(line.split('"').next().unwrap().split(' ').count(), 2);
        // The ends are 2 dollars apart, so the labels are pushed apart.
        let ys: Vec<f64> = html
            .split("<text class=\"dr-label")
            .skip(1)
            .take(2)
            .map(|s| {
                let s = &s[s.find("y=\"").unwrap() + 3..];
                s[..s.find('"').unwrap()].parse().unwrap()
            })
            .collect();
        assert!(ys[0] > ys[1] + 30.0 || ys[1] > ys[0] + 30.0, "{ys:?}");
        // The own line ends above the reference line (80 > 78), so its label does too.
        assert!(ys[0] < ys[1], "{ys:?}");

        let ag = ToolValue {
            tool: "antigravity".into(),
            months: vec![
                crate::value::MonthValue {
                    month: "2026-11".into(),
                    complete: true,
                    usage: Default::default(),
                    multiple: Some(33.2),
                    price_usd: Some(20.0),
                    paid_usd: Some(20.0),
                    days_covered: 30.0,
                    projected_cost_usd: None,
                    credit_funded_cost_usd: None,
                },
                crate::value::MonthValue {
                    month: "2026-12".into(),
                    complete: false,
                    usage: Default::default(),
                    multiple: Some(31.4),
                    price_usd: Some(20.0),
                    paid_usd: Some(20.0),
                    days_covered: 30.0,
                    projected_cost_usd: None,
                    credit_funded_cost_usd: None,
                },
            ],
            ..Default::default()
        };
        let bars = multiple_bars(&ag);
        // Two bars, in the desktop drawing and again in the phone's.
        assert_eq!(bars.matches("<rect").count(), 4);
        assert!(bars.contains("class=\"mult-bars value-wide\" viewBox=\"0 0 560 "));
        assert!(bars.contains("class=\"mult-bars value-narrow\" viewBox=\"0 0 340 "));
        assert_eq!(bars.matches("33.2&times;</text>").count(), 2);
        assert!(bars.contains("Nov: 33.2 times the list price"));
        assert!(bars.contains("<rect class=\"partial\""));
        assert!(multiple_bars(&ToolValue::default()).is_empty());
    }
}
