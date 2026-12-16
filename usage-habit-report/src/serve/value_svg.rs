//! Figures for the subscription value page: offline inline SVG with zero
//! `url(...)` references, pure-CSS radio tabs, and tool-hue color encoding.

use super::html::{display_tool, esc, fmt_usd_whole, nice_step};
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

    let mut out = String::from(
        "<div class=\"value-subhead\"><h2>What each plan buys</h2>\
        <p>Each colored block represents one month at that tool's list price, weighted by active days. Read pairs from left to right, top to bottom.</p></div>\
        <div class=\"buy-list\">",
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
            .then(|| format!(" &middot; {:.0}d", pace.days))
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
    let key = match t.reference_model.as_deref() {
        Some(m) => format!(
            "Solid line at each month's prices. Dashes use <code>{}</code> throughout. Hollow dots mark fewer than {DRIFT_MIN_RUNS} full windows.",
            esc(m)
        ),
        None => format!(
            "Solid line at each month's prices. Hollow dots mark fewer than {DRIFT_MIN_RUNS} full windows."
        ),
    };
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
        {bodies}<p class=\"note\">{caption}</p></figure>"
    )
}

/// Monthly drift SVGs (`560 × 250` desktop `.value-wide`, `360 × 236` mobile
/// `.value-narrow`) with Y-axis gridlines, translucent area, dashed reference
/// baseline, and non-overlapping dollar labels.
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
        (560.0, 250.0, 64.0, 548.0, 58.0, 84.0, 526.0, 42.0, 212.0, 236.0, 5.0)
    } else {
        (360.0, 236.0, 48.0, 352.0, 44.0, 62.0, 338.0, 34.0, 198.0, 224.0, 4.5)
    };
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

    let own_pts: String = (0..n)
        .map(|i| format!("{:.1},{:.1}", x(i), y(points[i].1)))
        .collect::<Vec<_>>()
        .join(" ");
    let _ = write!(
        body,
        "<polygon class=\"dr-area\" points=\"{x0:.1},{y_base:.1} {own_pts} {x1:.1},{y_base:.1}\"/>"
    );
    if reference.is_some() {
        let ref_pts: String = (0..n)
            .filter_map(|i| Some(format!("{:.1},{:.1}", x(i), y(points[i].0.per_window.reference_cost_usd?))))
            .collect::<Vec<_>>()
            .join(" ");
        if !ref_pts.is_empty() {
            let _ = write!(body, "<polyline class=\"dr-ref\" points=\"{ref_pts}\"/>");
        }
    }
    let _ = write!(body, "<polyline class=\"dr-own\" points=\"{own_pts}\"/>");

    let thin_labels = if wide { n > 8 } else { n > 5 };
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
        let show_label = if !thin_labels {
            true
        } else {
            i == 0 || i == n - 1 || (i % 2 == 0 && (x(n - 1) - cx) >= 48.0)
        };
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
    toggled_figure(
        "model-windows",
        t,
        |_| "Full windows by main model".to_string(),
        None,
        "Lines span the lowest to highest estimate. The dot marks the median; the final number counts full windows.",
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
        let tip = format!(
            "{}: {} a full {window} window (median of {}), {} to {}",
            m.model,
            dollars(m.median_cost_usd),
            m.windows,
            dollars(m.min_cost_usd),
            dollars(m.max_cost_usd)
        );
        let x_lo = x(m.min_cost_usd);
        let x_hi = x(m.max_cost_usd).max(x_lo + 1.0);
        let x_med = x(m.median_cost_usd);
        let _ = write!(
            body,
            "<g><title>{}</title>\
            <text class=\"num\" x=\"2\" y=\"{:.1}\" text-anchor=\"start\">{}</text>\
            <path class=\"mw-range\" d=\"M{x_lo:.1} {mid:.1}H{x_hi:.1}\"/>\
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
}
