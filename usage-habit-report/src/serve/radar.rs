//! Small multiples of model task mix, rendered as offline SVG.
use super::data::{MatrixRow, ModelMatrix};
use super::html::{esc, fmt_int};
use std::{cmp::Reverse, fmt::Write};

/// Featured radar cards shown directly above the fold; the rest sit inside
/// a native disclosure so the gallery stays scannable.
pub const FEATURED_RADARS: usize = 6;
/// Minimum requests to earn a featured radar slot when higher-volume models exist.
const MIN_FEATURED_REQUESTS: i64 = 50;

const CX: f64 = 180.0;
const CY: f64 = 142.0;
const RADIUS: f64 = 88.0;

fn provider(model: Option<&str>) -> (&'static str, &'static str) {
    match model.unwrap_or("") {
        m if m.starts_with("claude-") => ("anthropic", "Anthropic"),
        m if m.starts_with("gpt-") || m.starts_with("o3") || m.starts_with("o4") => {
            ("openai", "OpenAI")
        }
        m if m.starts_with("gemini-") => ("google", "Google"),
        _ => ("unknown", "Other / unknown provider"),
    }
}

/// Provider groups, then newest major generation and model tier. Minor
/// versions break ties within a tier; unknown families follow named tiers.
fn model_order(model: Option<&str>) -> (u8, Reverse<u32>, u8, Reverse<Vec<u32>>) {
    let provider = match provider(model).0 {
        "anthropic" => 0,
        "openai" => 1,
        "google" => 2,
        _ => 3,
    };
    let parts = model.unwrap_or("").split('-').collect::<Vec<_>>();
    let family = if provider == 0 {
        parts.get(1)
    } else {
        parts.get(2)
    }
    .copied();
    let tier = match (provider, family) {
        (0, Some("fable")) | (1, Some("astra")) | (2, Some("argon" | "carbon")) => 0,
        (0, Some("opus")) | (1, Some("sol")) | (2, Some("pro" | "neon")) => 1,
        (0, Some("sonnet")) | (1, Some("terra")) | (2, Some("flash" | "hydrogen")) => 2,
        (0, Some("haiku")) | (1, Some("luna")) | (2, Some("nano" | "lite")) => 3,
        _ => 4,
    };
    let version = if provider == 0 {
        parts
            .iter()
            .skip(2)
            .filter_map(|p| p.parse::<u32>().ok())
            .collect::<Vec<_>>()
    } else if provider < 3 {
        parts
            .get(1)
            .into_iter()
            .flat_map(|p| p.split('.'))
            .filter_map(|p| p.parse::<u32>().ok())
            .collect()
    } else {
        Vec::new()
    };
    (
        provider,
        Reverse(version.first().copied().unwrap_or(0)),
        tier,
        Reverse(version),
    )
}

fn point(axis: usize, axes: usize, radius: f64) -> (f64, f64) {
    let angle = std::f64::consts::TAU * axis as f64 / axes as f64 - std::f64::consts::FRAC_PI_2;
    (CX + radius * angle.cos(), CY + radius * angle.sin())
}

fn label_pos(axis: usize, axes: usize) -> (f64, f64) {
    // Hand-balanced positions for the standard 8 task kinds so multi-word
    // labels ("Data analysis", "Ops config") keep symmetric margins on every side.
    const EIGHT: [(f64, f64); 8] = [
        (180.0, 18.0),
        (281.0, 48.0),
        (313.0, 138.0),
        (278.0, 228.0),
        (180.0, 256.0),
        (80.0, 228.0),
        (48.0, 138.0),
        (79.0, 48.0),
    ];
    if axes == 8 {
        return EIGHT[axis];
    }
    let angle = std::f64::consts::TAU * axis as f64 / axes as f64 - std::f64::consts::FRAC_PI_2;
    let x = (CX + 130.0 * angle.cos()).clamp(46.0, 314.0);
    let y = (CY + 114.0 * angle.sin()).clamp(18.0, 256.0);
    (x, y)
}

fn polygon(values: impl Iterator<Item = f64>, axes: usize) -> String {
    values
        .enumerate()
        .map(|(i, radius)| {
            let (x, y) = point(i, axes, radius);
            format!("{x:.2},{y:.2}")
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn format_kind_label(kind: &str) -> String {
    let clean = kind.replace('-', " ");
    let mut chars = clean.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

fn chart(row: &MatrixRow, kinds: &[String], index: usize) -> String {
    let model = row.model.as_deref().unwrap_or("Unknown model");
    let (provider, _provider_name) = provider(row.model.as_deref());
    let axes = kinds.len();
    let peak = row.counts.iter().copied().max().unwrap_or(0);
    let peak_idx = row
        .counts
        .iter()
        .position(|c| *c == peak)
        .unwrap_or(0);
    let radius = |count: i64| RADIUS * count as f64 / peak.max(1) as f64;
    let share = |count: i64| {
        if row.total > 0 {
            count as f64 / row.total as f64
        } else {
            0.0
        }
    };
    let top_kind = kinds
        .get(peak_idx)
        .map(|k| k.replace('-', " "))
        .unwrap_or_default();
    let top_pct = share(peak) * 100.0;
    let description = kinds
        .iter()
        .zip(&row.counts)
        .map(|(kind, count)| {
            format!(
                "{kind}: {} requests, {:.1}%",
                fmt_int(*count),
                100.0 * share(*count)
            )
        })
        .collect::<Vec<_>>()
        .join("; ");
    let top_note = if peak > 0 && !top_kind.is_empty() {
        format!(" &middot; <strong>{} {:.1}%</strong>", esc(&top_kind), top_pct)
    } else {
        String::new()
    };
    let mut out = format!(
        "<figure class=\"model-radar\" data-provider=\"{provider}\"><figcaption><h3>{}</h3><p>{} requests{top_note}</p></figcaption><svg viewBox=\"0 0 360 290\" role=\"img\" aria-labelledby=\"radar-{index}-title radar-{index}-desc\"><title id=\"radar-{index}-title\">{} task mix</title><desc id=\"radar-{index}-desc\">Share of this model's requests. The outer ring is the largest topic, {:.1}%. {}.</desc>",
        esc(model),
        fmt_int(row.total),
        esc(model),
        top_pct,
        esc(&description)
    );
    for ring in 1..=4 {
        let points = polygon((0..axes).map(|_| RADIUS * ring as f64 / 4.0), axes);
        let _ = write!(out, "<polygon class=\"radar-ring\" points=\"{points}\"/>");
    }
    for axis in 0..axes {
        let (x, y) = point(axis, axes, RADIUS);
        let _ = write!(
            out,
            "<line class=\"radar-axis\" x1=\"{CX:.0}\" y1=\"{CY:.0}\" x2=\"{x:.2}\" y2=\"{y:.2}\"/>"
        );
    }
    let points = polygon(row.counts.iter().map(|count| radius(*count)), axes);
    let _ = write!(out, "<polygon class=\"radar-area\" points=\"{points}\"/>");
    for (axis, (kind, count)) in kinds.iter().zip(&row.counts).enumerate() {
        let (x, y) = label_pos(axis, axes);
        let (px, py) = point(axis, axes, radius(*count));
        let label_class = if *count == peak && peak > 0 {
            " class=\"num\""
        } else {
            ""
        };
        let _ = write!(
            out,
            "<circle class=\"radar-point\" cx=\"{px:.2}\" cy=\"{py:.2}\" r=\"3\"><title>{}: {} requests ({:.1}%)</title></circle><text{label_class} x=\"{x:.1}\" y=\"{y:.1}\" text-anchor=\"middle\">{}</text><text class=\"radar-share\" x=\"{x:.1}\" y=\"{:.1}\" text-anchor=\"middle\">{:.1}%</text>",
            esc(kind),
            fmt_int(*count),
            share(*count) * 100.0,
            esc(&format_kind_label(kind)),
            y + 19.0,
            share(*count) * 100.0
        );
    }
    out.push_str("</svg></figure>");
    out
}

pub(super) fn render(matrix: &ModelMatrix) -> String {
    let mut rows = matrix.all_rows.iter().collect::<Vec<_>>();
    // Most requested models first so active workhorses lead the gallery;
    // provider and generation order break ties deterministically.
    rows.sort_by_key(|row| (Reverse(row.total), model_order(row.model.as_deref())));

    let qualified = rows
        .iter()
        .take(FEATURED_RADARS)
        .take_while(|row| row.total >= MIN_FEATURED_REQUESTS)
        .count();
    let featured = if qualified > 0 {
        qualified
    } else {
        rows.len().min(FEATURED_RADARS)
    };
    let mut out = String::new();
    if featured > 3 {
        out.push_str(
            "<input type=\"checkbox\" class=\"sr mobile-radars-toggle\" id=\"radars-more-m\">",
        );
    }
    out.push_str("<div class=\"gallery gallery-featured\">");
    for (i, row) in rows[..featured].iter().enumerate() {
        out.push_str(&chart(row, &matrix.kinds, i));
    }
    out.push_str("</div>");
    if featured > 3 {
        let extra = featured - 3;
        let _ = write!(
            out,
            "<label class=\"mobile-radars-btn\" for=\"radars-more-m\"><span class=\"more-label\">Show {extra} more featured model{}</span><span class=\"less-label\">Show fewer featured models</span></label>",
            if extra == 1 { "" } else { "s" }
        );
    }

    if rows.len() > featured {
        let more = rows.len() - featured;
        let _ = write!(
            out,
            "<details class=\"more-radars\"><summary>{more} more model{}</summary><div class=\"gallery\">",
            if more == 1 { "" } else { "s" }
        );
        for (i, row) in rows[featured..].iter().enumerate() {
            out.push_str(&chart(row, &matrix.kinds, featured + i));
        }
        out.push_str("</div></details>");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chart_uses_request_shares_and_keeps_exact_counts_accessible() {
        let row = MatrixRow {
            model: Some("claude-test<&".into()),
            models: 1,
            counts: vec![3, 1, 0, 0, 0, 0, 0, 0],
            total: 4,
        };
        let kinds = crate::labels::KINDS
            .iter()
            .map(|s| s.to_string())
            .collect::<Vec<_>>();
        let html = chart(&row, &kinds, 7);
        assert!(html.contains("data-provider=\"anthropic\""));
        assert!(html.contains("claude-test&lt;&amp;"));
        assert!(html.contains("research: 3 requests, 75.0%"));
        assert!(html.contains("coding: 1 requests, 25.0%"));
        assert!(html.contains("radar-7-title radar-7-desc"));
        // The largest topic reaches the full radius (88); other topics keep their ratios.
        assert!(html.contains("radar-area\" points=\"180.00,54.00 200.74,121.26"));
        assert!(!html.contains("Outer ring"));
        assert!(html.contains("largest topic, 75.0%"));
        assert!(html.contains(">75.0%</text>"));
        let empty = chart(
            &MatrixRow {
                total: 0,
                counts: vec![0; 8],
                ..row
            },
            &kinds,
            8,
        );
        assert!(!empty.contains("NaN") && !empty.contains("inf"));
    }

    #[test]
    fn most_requested_models_lead_and_long_tail_folds_into_disclosure() {
        let rows = [
            ("gemini-most", 800),
            ("claude-haiku-4-5", 700),
            ("claude-haiku-5-5", 600),
            ("gpt-medium", 500),
            ("claude-opus-4-6", 400),
            ("claude-opus-5-5", 300),
            ("claude-sonnet-5-5", 200),
            ("claude-fable-5-1", 100),
            ("unknown", 10),
        ]
        .into_iter()
        .map(|(name, total)| MatrixRow {
            model: Some(name.into()),
            models: 1,
            total,
            counts: vec![total, 0, 0, 0, 0, 0, 0, 0],
        })
        .collect();
        let html = render(&ModelMatrix {
            kinds: crate::labels::KINDS.iter().map(|k| k.to_string()).collect(),
            all_rows: rows,
            ..ModelMatrix::default()
        });
        assert!(html.contains("<details class=\"more-radars\"><summary>3 more models</summary>"));
        let positions = [
            "gemini-most",
            "claude-haiku-4-5",
            "claude-haiku-5-5",
            "gpt-medium",
            "claude-opus-4-6",
            "claude-opus-5-5",
            "claude-sonnet-5-5",
            "claude-fable-5-1",
            "unknown",
        ]
        .map(|name| html.find(&format!("<h3>{name}</h3>")).unwrap());
        assert!(positions.windows(2).all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn openai_and_google_follow_tiers_then_older_generations() {
        let mut names = [
            "gpt-5.6-luna",
            "gemini-3.8-flash",
            "gpt-6-luna",
            "gpt-6-sol",
            "gpt-6-astra",
            "gemini-4-argon",
            "gpt-6.1-sol",
            "gpt-5.6-terra",
            "gpt-5.6-sol",
            "gemini-3.1-pro",
            "gpt-5.5",
        ];
        names.sort_by_key(|m| model_order(Some(m)));
        assert_eq!(
            names,
            [
                "gpt-6-astra",
                "gpt-6.1-sol",
                "gpt-6-sol",
                "gpt-6-luna",
                "gpt-5.6-sol",
                "gpt-5.6-terra",
                "gpt-5.6-luna",
                "gpt-5.5",
                "gemini-4-argon",
                "gemini-3.1-pro",
                "gemini-3.8-flash",
            ]
        );
    }

    #[test]
    fn provider_colors_follow_models_even_when_used_in_another_tool() {
        assert_eq!(provider(Some("claude-opus-5-5")).0, "anthropic");
        assert_eq!(provider(Some("gpt-6.1-sol")).0, "openai");
        assert_eq!(provider(Some("gemini-3.8-flash")).0, "google");
        assert_eq!(provider(Some("unrecognized-model")).0, "unknown");
    }
}
