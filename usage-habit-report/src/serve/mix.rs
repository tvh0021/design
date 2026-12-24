//! Task mix by model as one aligned share matrix: a row per model, a column
//! per task kind, every bar on the same 0 to 100 % scale.
use super::data::ModelMatrix;
use super::html::{esc, fmt_int};
use std::{cmp::Reverse, fmt::Write};

/// Rows shown before the rest fold behind "Show all models".
pub const MIX_ROWS: usize = 12;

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

pub(super) fn format_kind_label(kind: &str) -> String {
    let clean = kind.replace('-', " ");
    let mut chars = clean.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// "39.8%", "<0.1%" for a non-zero share that rounds to nothing, "0".
fn share_label(count: i64, total: i64) -> String {
    if count == 0 || total == 0 {
        return "<span class=\"zero\">0</span>".into();
    }
    let pct = 100.0 * count as f64 / total as f64;
    if pct < 0.05 {
        "&lt;0.1%".into()
    } else {
        format!("{pct:.1}%")
    }
}

/// One table: models down the side, most requested first; task kinds across
/// the top, most requested first. Each cell is the share of that model's
/// requests, as a number and a bar, and every bar uses the same 0 to 100 %
/// width, so cells compare across rows and columns alike. The leading column
/// carries request volume on its own linear scale. Rows past [`MIX_ROWS`]
/// fold behind a pure-CSS checkbox; `dashboard.js` adds sorting by column.
pub(super) fn render(matrix: &ModelMatrix) -> String {
    let mut rows = matrix.all_rows.iter().collect::<Vec<_>>();
    rows.sort_by_key(|row| (Reverse(row.total), model_order(row.model.as_deref())));
    let order = matrix.kind_order();
    let peak = rows.iter().map(|r| r.total).max().unwrap_or(0).max(1);

    let mut out = String::new();
    let folded = rows.len() > MIX_ROWS;
    if folded {
        out.push_str("<input type=\"checkbox\" class=\"sr mix-all\" id=\"mix-all\">");
    }
    // The stylesheet sizes the table from the number of task kinds, so a
    // one-word heading such as "Debugging" always fits its column.
    let _ = write!(
        out,
        "<div class=\"table-wrap mix-wrap\" style=\"--kinds:{}\" tabindex=\"0\" role=\"region\" aria-label=\"Task mix table\">\
        <table class=\"mix\"><thead><tr><th scope=\"col\" class=\"mix-model\">Model</th>\
        <th scope=\"col\" class=\"mix-req\" data-sort=\"req\" aria-sort=\"descending\"><span class=\"sort\">Requests</span></th>",
        order.len()
    );
    for (n, &k) in order.iter().enumerate() {
        let overall = if matrix.total > 0 {
            100.0 * matrix.col_totals[k] as f64 / matrix.total as f64
        } else {
            0.0
        };
        let _ = write!(
            out,
            "<th scope=\"col\" data-sort=\"{n}\"><span class=\"sort\">{}</span><small>{overall:.0}% overall</small></th>",
            esc(&format_kind_label(&matrix.kinds[k]))
        );
    }
    out.push_str("</tr></thead><tbody>");
    for row in &rows {
        let (provider, provider_name) = provider(row.model.as_deref());
        let name = match &row.model {
            Some(m) => esc(m),
            None => "<span class=\"untitled\">unknown model</span>".into(),
        };
        let _ = write!(
            out,
            "<tr data-provider=\"{provider}\"><th scope=\"row\" title=\"{provider_name}\"><i class=\"mark\" aria-hidden=\"true\"></i>{name}</th>\
            <td class=\"mix-req\" data-v=\"{}\"><span class=\"n\">{}</span><span class=\"bar\" aria-hidden=\"true\"><i style=\"width:{:.2}%\"></i></span></td>",
            row.total,
            fmt_int(row.total),
            100.0 * row.total as f64 / peak as f64
        );
        for &k in &order {
            let count = row.counts.get(k).copied().unwrap_or(0);
            let pct = if row.total > 0 {
                100.0 * count as f64 / row.total as f64
            } else {
                0.0
            };
            let _ = write!(
                out,
                "<td data-v=\"{pct:.4}\" title=\"{} of {} requests, {}\"><span class=\"n\">{}</span><span class=\"bar\" aria-hidden=\"true\"><i style=\"width:{pct:.2}%\"></i></span></td>",
                fmt_int(count),
                fmt_int(row.total),
                esc(&matrix.kinds[k]),
                share_label(count, row.total)
            );
        }
        out.push_str("</tr>");
    }
    out.push_str("</tbody></table></div>");
    if folded {
        let _ = write!(
            out,
            "<label class=\"mix-all-btn\" for=\"mix-all\"><span class=\"more-label\">Show all {} models</span><span class=\"less-label\">Show the top {MIX_ROWS} only</span></label>",
            rows.len()
        );
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::serve::data::MatrixRow;

    fn kinds() -> Vec<String> {
        crate::labels::KINDS.iter().map(|k| k.to_string()).collect()
    }

    #[test]
    fn cells_are_shares_of_the_models_requests_on_one_scale() {
        // Kinds follow labels::KINDS; counts put 3 in the first and 1 in the second.
        let kinds = kinds();
        let rows = vec![
            MatrixRow {
                model: Some("claude-test<&".into()),
                models: 1,
                counts: vec![3, 1, 0, 0, 0, 0, 0, 0],
                total: 4,
            },
            MatrixRow {
                model: Some("gpt-small".into()),
                models: 1,
                counts: vec![0, 2, 0, 0, 0, 0, 0, 0],
                total: 2,
            },
            MatrixRow {
                model: None,
                models: 1,
                counts: vec![0; 8],
                total: 0,
            },
        ];
        let html = render(&ModelMatrix {
            kinds: kinds.clone(),
            col_totals: vec![3, 3, 0, 0, 0, 0, 0, 0],
            total: 6,
            all_rows: rows,
            ..ModelMatrix::default()
        });
        assert!(html.contains("<tr data-provider=\"anthropic\"><th scope=\"row\" title=\"Anthropic\"><i class=\"mark\" aria-hidden=\"true\"></i>claude-test&lt;&amp;</th>"));
        // Volume: 4 of a peak of 4 fills the bar; 2 fills half.
        assert!(html.contains("data-v=\"4\"><span class=\"n\">4</span><span class=\"bar\" aria-hidden=\"true\"><i style=\"width:100.00%\">"));
        assert!(html.contains("data-v=\"2\"><span class=\"n\">2</span><span class=\"bar\" aria-hidden=\"true\"><i style=\"width:50.00%\">"));
        // Shares: bar width is the share itself, whatever the model's peak.
        assert!(html.contains(&format!(
            "title=\"3 of 4 requests, {}\"><span class=\"n\">75.0%</span><span class=\"bar\" aria-hidden=\"true\"><i style=\"width:75.00%\">",
            kinds[0]
        )));
        assert!(html.contains(&format!(
            "title=\"1 of 4 requests, {}\"><span class=\"n\">25.0%</span><span class=\"bar\" aria-hidden=\"true\"><i style=\"width:25.00%\">",
            kinds[1]
        )));
        assert!(html.contains("<span class=\"n\">100.0%</span>"));
        assert!(html.contains("unknown model"));
        assert!(!html.contains("NaN") && !html.contains("inf"));
        assert!(!html.contains("mix-all"), "three models need no fold");
        assert_eq!(share_label(1, 5000), "&lt;0.1%");
    }

    #[test]
    fn columns_follow_overall_share_and_rows_follow_requests() {
        let kinds = kinds();
        let rows: Vec<MatrixRow> = (0..14)
            .map(|i| MatrixRow {
                model: Some(format!("gpt-model-{i:02}")),
                models: 1,
                counts: vec![0, 0, 0, 0, 0, 100 + i, 0, 10],
                total: 110 + i,
            })
            .collect();
        let m = ModelMatrix {
            kinds: kinds.clone(),
            col_totals: vec![0, 0, 0, 0, 0, 1491, 0, 140],
            total: 1631,
            all_rows: rows,
            ..ModelMatrix::default()
        };
        assert_eq!(&m.kind_order()[..2], [5, 7]);
        let html = render(&m);
        let heads: Vec<usize> = [5usize, 7, 0]
            .iter()
            .map(|k| {
                html.find(&format!("<span class=\"sort\">{}</span>", format_kind_label(&kinds[*k])))
                    .unwrap()
            })
            .collect();
        assert!(heads.windows(2).all(|p| p[0] < p[1]));
        assert!(html.contains("<small>91% overall</small>"));
        let first = html.find("gpt-model-13").unwrap();
        let last = html.find("gpt-model-00").unwrap();
        assert!(first < last, "most requested model leads");
        assert_eq!(html.matches("<tr data-provider").count(), 14);
        assert!(html.contains("<span class=\"more-label\">Show all 14 models</span>"));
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
