//! Static public exports use the private dashboard's queries and templates.
//! Only the page model is redacted, before any HTML is rendered.

use super::{data::Window, html, routes};
use crate::value::Detail;
use anyhow::{Context, Result};
use chrono::Local;
use rusqlite::Connection;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

/// Relative filenames work both on Pages and under file://.
pub fn filename(window: Window, tool: Option<&str>, single_window: bool) -> String {
    let window = if single_window || window == Window::FourWeeks {
        String::new()
    } else {
        format!("-{}", window.key())
    };
    let tool = tool.map(|t| format!("-{t}")).unwrap_or_default();
    format!("index{window}{tool}.html")
}

const PROJECT_PREFIX: &str = "project";
const UNKNOWN_PROJECT: &str = "unknown";

/// One mapping for the whole run, including projects outside the top ten.
/// All-time estimated cost descending, then path for deterministic ties.
struct Redaction {
    projects: BTreeMap<String, String>,
    public_projects: BTreeMap<String, String>,
    /// "16 Dec 2026": public pages state the day they were generated, never
    /// the weekday or the clock time.
    generated: String,
}

/// The suffix of the pseudonym at `index`: `A` to `Z`, then `27`, `28` and so
/// on. Numbers follow the single letters because letter pairs can spell words
/// ("CV") and read as real project names.
fn suffix(index: usize) -> String {
    match u8::try_from(index) {
        Ok(i) if i < 26 => char::from(b'A' + i).to_string(),
        _ => (index + 1).to_string(),
    }
}

fn round(cost: &mut Option<f64>) {
    *cost = cost.map(f64::round);
}

impl Redaction {
    #[cfg(test)]
    fn load(conn: &Connection, now_ms: i64) -> Result<Self> {
        Self::load_with(conn, crate::public_projects::load()?, now_ms)
    }

    fn load_with(
        conn: &Connection,
        public_projects: BTreeMap<String, String>,
        now_ms: i64,
    ) -> Result<Self> {
        let mut projects = crate::project::list(conn, None, now_ms)?.projects;
        projects.sort_by(|a, b| {
            b.tokens
                .estimated_cost_usd
                .unwrap_or(0.0)
                .total_cmp(&a.tokens.estimated_cost_usd.unwrap_or(0.0))
                .then(a.project.cmp(&b.project))
        });
        Ok(Self {
            generated: routes::date_label(now_ms, &Local),
            public_projects,
            projects: projects
                .into_iter()
                .filter_map(|p| p.project)
                .enumerate()
                .map(|(i, path)| (path, format!("{PROJECT_PREFIX} {}", suffix(i))))
                .collect(),
        })
    }

    fn project(
        &self,
        path: &mut Option<String>,
        name: &mut Option<String>,
        url: &mut Option<String>,
    ) {
        *url = path
            .as_ref()
            .and_then(|p| self.public_projects.get(p))
            .cloned();
        *name = path.as_ref().map(|p| {
            // Fail closed if a future query supplies a project absent from the mapping.
            self.projects
                .get(p)
                .cloned()
                .unwrap_or_else(|| format!("{PROJECT_PREFIX} {UNKNOWN_PROJECT}"))
        });
        if let Some(url) = url {
            *name = Some(crate::public_projects::name(url).to_owned());
        }
        *path = None;
    }

    fn apply(&self, p: &mut html::Page, windows: &[Window]) {
        p.audience = html::Audience::Public {
            windows: windows.to_vec(),
        };
        // Habit data: nothing on a public page resolves usage by hour of day,
        // weekday, or single day. The activity map is dropped from the model,
        // so no template can render it, and the clock goes with it.
        p.heatmap = None;
        p.now_label = self.generated.clone();
        // The header names the month the history starts in, not the day.
        // It is the month of the first column on the all-time page: a
        // calendar month beside a column of whole weeks would place the
        // first use in the few days where the two differ.
        p.first_label = p.facts.first_ts_ms.map(|t| first_month(t, &Local));
        p.tz_label.clear();
        // These rows have titles and ids but no project field. Keep the panel's
        // aggregate figures and replace this sub-list with an explanatory note.
        p.agents.heaviest_fanouts.clear();
        for line in p
            .sessions
            .longest
            .iter_mut()
            .chain(&mut p.sessions.costliest)
        {
            line.session_id.clear();
            line.title = None;
            self.project(
                &mut line.project,
                &mut line.project_name,
                &mut line.project_url,
            );
            round(&mut line.cost_usd);
        }
        for line in &mut p.projects.lines {
            self.project(
                &mut line.row.project,
                &mut line.row.name,
                &mut line.project_url,
            );
            round(&mut line.row.tokens.estimated_cost_usd);
            for (_, _, cost) in &mut line.tools {
                round(cost);
            }
        }
        round(&mut p.totals.total.estimated_cost_usd);
        for row in &mut p.totals.by_tool {
            round(&mut row.tokens.estimated_cost_usd);
        }
        for cell in p.spend.periods.iter_mut().flat_map(|p| &mut p.cells) {
            round(&mut cell.0);
        }
        // A tool first used this month would be projected from its first day,
        // and the projection would then give that day away. Every tool is
        // projected from the start of the month instead.
        // The month so far counts whole days, to the end of the week printed
        // in the footer: the exact figure would give the time of the export.
        if let Some(cur) = &mut p.spend.current {
            // A clock change makes a day 23 or 25 hours long, so a count
            // of days in 24-hour steps can sit an hour past a whole number.
            cur.days = cur.days.round();
            cur.elapsed = (cur.elapsed - 1.0 / 12.0).ceil().min(cur.days);
            for d in &mut cur.covered {
                *d = cur.elapsed;
            }
        }
        for cell in p
            .spend_totals
            .rows
            .iter_mut()
            .chain(&mut p.spend_totals.columns)
            .chain(std::iter::once(&mut p.spend_totals.all))
        {
            round(&mut cell.0);
        }
    }
}

/// Write all windows by default; an explicit window is written as index.html.
/// Each window includes all-tools and the three tool-filtered variants.
/// One read transaction keeps the pseudonyms and every page consistent while
/// another process scans the store. No migrations, pricing, or network access.
pub fn write(db: &Path, out: &Path, window: Option<Window>, now_ms: i64) -> Result<usize> {
    let conn =
        super::open_read_only(db)?.context("no usage store; run usage-habit-report scan first")?;
    conn.execute_batch("BEGIN DEFERRED")?;
    let pages = render_pages(&conn, window, now_ms)?;
    conn.execute_batch("COMMIT")?;
    std::fs::create_dir_all(out)?;
    for (name, body) in &pages {
        std::fs::write(out.join(name), body)?;
    }
    Ok(pages.len())
}

/// Render the same public pages as `write`, without filesystem side effects.
/// Callers own the read transaction when their connection can change.
pub fn render_pages(
    conn: &Connection,
    window: Option<Window>,
    now_ms: i64,
) -> Result<Vec<(String, String)>> {
    let cfg = crate::config::load()?;
    render_pages_with(conn, window, cfg.public_projects, &cfg.subscriptions, now_ms)
}

/// Render public pages with explicit config maps so `privacy::template_vocabulary`
/// stays independent of the user's `config.toml`.
pub(crate) fn render_pages_with(
    conn: &Connection,
    window: Option<Window>,
    public_projects: BTreeMap<String, String>,
    subscriptions: &BTreeMap<String, Vec<crate::value::Plan>>,
    now_ms: i64,
) -> Result<Vec<(String, String)>> {
    // The export is made as of the close of the last whole week: every
    // period in it is then a run of whole weeks, the same ones on every
    // page, and nothing printed moves with the day or hour the export ran.
    let now_ms = crate::value::week_close(now_ms, &Local);
    let _cut = Cut::new(conn, now_ms)?;
    let subscriptions = &plans_as_of(subscriptions, now_ms, &Local);
    let redaction = Redaction::load_with(conn, public_projects, now_ms)?;
    let windows = window
        .map(|w| vec![w])
        .unwrap_or_else(|| Window::ALL.to_vec());
    // Load and redact every page before writing, so query failures leave no partial export.
    let mut pages = Vec::new();
    for &w in &windows {
        for tool in std::iter::once(None).chain(super::data::TOOLS.into_iter().map(Some)) {
            let mut page = routes::load_page_with(
                conn,
                routes::Params {
                    window: Some(w),
                    tool,
                },
                subscriptions,
                now_ms,
                &Local,
                None,
                Detail::Coarse,
            )?;
            redaction.apply(&mut page, &windows);
            pages.push((filename(w, tool, windows.len() == 1), html::render(&page)));
        }
    }
    let mut value = routes::load_value_page_with(
        conn,
        subscriptions,
        now_ms,
        &Local,
        None,
        Detail::Coarse,
    )?;
    value.audience = html::Audience::Public {
        windows: windows.to_vec(),
    };
    value.round_costs();
    value.drop_habit_detail(routes::date_label(now_ms, &Local));
    pages.push((VALUE_FILENAME.to_owned(), super::value_html::render(&value)));
    Ok(pages)
}

/// "Oct 2026": the month, as a run of whole weeks, that holds `ms`.
fn first_month(ms: i64, tz: &impl chrono::TimeZone) -> String {
    super::value_html::fmt_month_year(&Detail::Coarse.month_key(ms, tz))
}

/// The plans as they stood when the week closed. The config has no history,
/// so a plan change written into it this week would otherwise change the
/// pages on the day it was written: a plan that starts later is left out,
/// and one that ends later is still running.
fn plans_as_of(
    subscriptions: &BTreeMap<String, Vec<crate::value::Plan>>,
    asof_ms: i64,
    tz: &impl chrono::TimeZone,
) -> BTreeMap<String, Vec<crate::value::Plan>> {
    let Some(next) = tz
        .timestamp_millis_opt(asof_ms + 1)
        .single()
        .map(|t| t.naive_local())
    else {
        return subscriptions.clone();
    };
    subscriptions
        .iter()
        .map(|(tool, plans)| {
            let plans = plans
                .iter()
                .filter(|p| p.from.is_none_or(|from| from < next))
                .cloned()
                .map(|mut p| {
                    p.until = p.until.filter(|until| *until <= next);
                    p
                })
                .collect();
            (tool.clone(), plans)
        })
        .collect()
}

/// Hides everything after a moment from one connection, for as long as it
/// lives: temporary views named for the tables with times in them, which
/// SQLite resolves ahead of the tables themselves. Every query of the export
/// then reads a store that ends with the last whole week, without each one
/// having to say so. A session that began before the cut and ran past it is
/// kept as it stood at the cut.
struct Cut<'a>(&'a Connection);

impl<'a> Cut<'a> {
    const TABLES: [&'static str; 5] =
        ["requests", "limit_samples", "live_limits", "session_events", "sessions"];

    fn new(conn: &'a Connection, asof_ms: i64) -> Result<Self> {
        let cut = Cut(conn);
        for table in Self::TABLES {
            let cols: Vec<String> = conn
                .prepare("SELECT name FROM pragma_table_info(?1, 'main')")?
                .query_map([table], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            if cols.is_empty() {
                continue;
            }
            // (the column that places a row in time, the one clipped to the cut)
            let (at, clipped) = match table {
                "session_events" => ("start_ms", "end_ms"),
                "sessions" => ("started_at_ms", "ended_at_ms"),
                _ => ("ts_ms", ""),
            };
            // A session that ran past the cut ends at its last request
            // before it: where it stood when the week closed, with no trace
            // of how much later it went on.
            let session_end = format!(
                "CASE WHEN ended_at_ms > {asof_ms} THEN COALESCE((SELECT MAX(r.ts_ms) \
                 FROM main.requests r WHERE r.tool = t.tool AND r.session_id = t.session_id \
                 AND r.ts_ms <= {asof_ms}), started_at_ms) ELSE ended_at_ms END"
            );
            let list = cols
                .iter()
                .map(|c| {
                    if table == "sessions" && c == "ended_at_ms" {
                        format!("{session_end} AS \"{c}\"")
                    } else if table == "sessions" && c == "active_ms" {
                        format!(
                            "CASE WHEN ended_at_ms > {asof_ms} THEN MIN(active_ms, MAX(0, \
                             {session_end} - started_at_ms)) ELSE active_ms END AS \"{c}\""
                        )
                    } else if c == clipped {
                        format!("MIN(\"{c}\", {asof_ms}) AS \"{c}\"")
                    } else {
                        format!("\"{c}\"")
                    }
                })
                .collect::<Vec<_>>()
                .join(", ");
            // A session with no start of its own is placed by its first
            // request, then by its end. One with nothing to place it is left
            // out: counted from the day it was written, it would show that day.
            let placed = if table == "sessions" {
                format!(
                    "COALESCE(\"{at}\", (SELECT MIN(r.ts_ms) FROM main.requests r \
                     WHERE r.tool = t.tool AND r.session_id = t.session_id), \
                     ended_at_ms, {asof_ms} + 1)"
                )
            } else {
                format!("\"{at}\"")
            };
            conn.execute_batch(&format!(
                "CREATE TEMP VIEW \"{table}\" AS SELECT {list} FROM main.\"{table}\" t WHERE {placed} <= {asof_ms}"
            ))?;
        }
        Ok(cut)
    }
}

impl Drop for Cut<'_> {
    fn drop(&mut self) {
        for table in Self::TABLES {
            let _ = self
                .0
                .execute_batch(&format!("DROP VIEW IF EXISTS temp.\"{table}\""));
        }
    }
}

/// The subscription value page of the export, linked from every index page.
pub const VALUE_FILENAME: &str = "value.html";

/// Words generated by redaction, including suffixes for large project sets.
pub(crate) fn pseudonym_vocabulary(conn: &Connection) -> Result<BTreeSet<String>> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(DISTINCT project) FROM sessions WHERE project IS NOT NULL",
        [],
        |r| r.get(0),
    )?;
    Ok([PROJECT_PREFIX.to_owned(), UNKNOWN_PROJECT.to_owned()]
        .into_iter()
        .chain(
            (0..usize::try_from(count)?)
                .map(suffix)
                .filter(|word| word.len() >= 3),
        )
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::serve::data::tests::{NOW, panel_fixture};

    fn page(store: &crate::store::Store, window: Window) -> html::Page {
        routes::load_page(
            &store.conn,
            routes::Params {
                window: Some(window),
                tool: None,
            },
            NOW,
            &Local,
            None,
        )
        .unwrap()
    }

    #[test]
    fn pseudonym_vocabulary_includes_long_suffixes() {
        let store = crate::store::Store::open_in_memory().unwrap();
        store.conn.execute_batch("WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i + 1 FROM n WHERE i < 702) INSERT INTO sessions (tool, session_id, project) SELECT 'codex', 'fixture-' || i, '/home/demo/folder-' || i FROM n;").unwrap();
        let words = pseudonym_vocabulary(&store.conn).unwrap();
        assert!(words.contains("100"));
        assert!(words.contains("703"));
        assert!(!words.contains("704"));
        assert!(!words.contains("99"));
        assert!(words.contains(PROJECT_PREFIX));
        assert!(words.contains(UNKNOWN_PROJECT));
    }

    #[test]
    fn project_pseudonyms_are_stable_across_windows_and_remove_paths() {
        let store = panel_fixture();
        let redaction = Redaction::load(&store.conn, NOW).unwrap();
        assert_eq!(
            redaction.projects,
            Redaction::load(&store.conn, NOW).unwrap().projects
        );
        for window in Window::ALL {
            let mut p = page(&store, window);
            let expected: Vec<_> = p
                .projects
                .lines
                .iter()
                .map(|l| {
                    l.row
                        .project
                        .as_ref()
                        .map(|path| redaction.projects[path].clone())
                })
                .collect();
            redaction.apply(&mut p, &Window::ALL);
            for (line, name) in p.projects.lines.iter().zip(expected) {
                assert!(line.row.project.is_none());
                assert_eq!(line.row.name, name);
            }
            for s in p.sessions.longest.iter().chain(&p.sessions.costliest) {
                assert!(s.project.is_none());
                assert!(
                    s.project_name
                        .as_ref()
                        .is_none_or(|n| n.starts_with("project "))
                );
            }
            let html = html::render(&p);
            assert!(!html.contains("title=\"/"));
            assert!(!html.contains("/home/demo/"));
        }
        assert_eq!(
            [1, 26, 27, 28, 100, 703].map(|position| suffix(position - 1)),
            ["A", "Z", "27", "28", "100", "703"]
        );
    }

    #[test]
    fn projects_past_the_alphabet_are_numbered_in_cost_order() {
        let store = crate::store::Store::open_in_memory().unwrap();
        store
            .conn
            .execute_batch(
                "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 100)
                 INSERT INTO sessions (tool, session_id, project)
                   SELECT 'codex', 's' || i, '/home/demo/folder-' || i FROM n;
                 INSERT INTO requests (tool, request_key, session_id, ts_ms, cost_usd)
                   SELECT tool, session_id, session_id, 1792380600000,
                          1000.0 - CAST(substr(session_id, 2) AS INTEGER) FROM sessions;",
            )
            .unwrap();
        let redaction = Redaction::load(&store.conn, NOW).unwrap();
        for (position, label) in [
            (1, "project A"),
            (26, "project Z"),
            (27, "project 27"),
            (100, "project 100"),
        ] {
            assert_eq!(
                redaction.projects[&format!("/home/demo/folder-{position}")],
                label
            );
        }
        let distinct: BTreeSet<_> = redaction.projects.values().collect();
        assert_eq!(distinct.len(), 100);
    }

    #[test]
    fn session_titles_and_ids_are_removed_before_rendering() {
        let store = panel_fixture();
        let mut p = page(&store, Window::All);
        assert!(!p.agents.heaviest_fanouts.is_empty());
        Redaction::load(&store.conn, NOW)
            .unwrap()
            .apply(&mut p, &Window::ALL);
        assert!(p.agents.heaviest_fanouts.is_empty());
        for s in p.sessions.longest.iter().chain(&p.sessions.costliest) {
            assert!(s.session_id.is_empty());
            assert!(s.title.is_none());
        }
        let html = html::render(&p);
        assert!(!html.contains("Heaviest fan-outs"));
        assert!(!html.contains("Active time"));
        assert!(!html.contains("delegation records"));
        assert!(!html.contains("<section id=\"sessions\""));
        assert!(!html.contains("<section id=\"cache\""));
        assert!(!html.contains("Demo task"));
        assert!(!html.contains("untitled session"));
    }

    /// The export holds whole weeks only: made on any day of one week it is
    /// the same, whatever was used since the week before closed, and that
    /// use appears once its own week has closed.
    #[test]
    fn the_first_month_is_the_one_its_column_is_named_for() {
        use chrono::{TimeZone, Utc};
        let at = |y, m, d| Utc.with_ymd_and_hms(y, m, d, 9, 0, 0).unwrap().timestamp_millis();
        // 1 Nov 2026 closes a week that lies mostly in October, 30 Nov opens
        // one that lies mostly in December, and 1 Jan 2027 sits in the last
        // week of December.
        assert_eq!(first_month(at(2026, 10, 31), &Utc), "Oct 2026");
        assert_eq!(first_month(at(2026, 11, 1), &Utc), "Oct 2026");
        assert_eq!(first_month(at(2026, 11, 30), &Utc), "Dec 2026");
        assert_eq!(first_month(at(2027, 1, 1), &Utc), "Dec 2026");
        assert_eq!(first_month(at(2027, 1, 4), &Utc), "Jan 2027");
    }

    #[test]
    fn plans_are_shown_as_they_stood_when_the_week_closed() {
        use chrono::{TimeZone, Utc};
        let subs = crate::config::parse(
            "[subscriptions]\n\
             codex = 20 \"Plan A\" until=2026-12-21\n\
             codex = 100 \"Plan Z\" from=2026-12-22\n\
             codex = 30 \"Plan B\" from=2026-11-10 until=2026-12-20\n\
             codex = 40 \"Plan C\" from=2026-12-21\n",
        )
        .unwrap()
        .subscriptions;
        // The week closes with 20 Dec 2026.
        let asof = crate::value::week_close(
            Utc.with_ymd_and_hms(2026, 12, 23, 9, 0, 0).unwrap().timestamp_millis(),
            &Utc,
        );
        let seen = plans_as_of(&subs, asof, &Utc);
        let plans: Vec<(&str, bool)> = seen["codex"]
            .iter()
            .map(|p| (p.name.as_str(), p.until.is_some()))
            .collect();
        // A change dated in the week still running is not there yet. A plan
        // that ended with the week has ended.
        assert_eq!(plans, [("Plan A", false), ("Plan B", true)]);
    }

    #[test]
    fn the_export_is_the_same_on_every_day_of_a_week() {
        let store = panel_fixture();
        let day = 86_400_000i64;
        let week_start = crate::value::week_close(NOW, &Local) + 1;
        let render = |now: i64| {
            render_pages_with(&store.conn, None, BTreeMap::new(), &BTreeMap::new(), now).unwrap()
        };
        let early = render(week_start + day / 24);
        store
            .conn
            .execute_batch(&format!(
                "INSERT INTO sessions (tool, session_id, started_at_ms, ended_at_ms)
                   VALUES ('codex', 'after-the-cut', {at}, {at});
                 INSERT INTO requests (tool, request_key, session_id, ts_ms, model, input_tokens, output_tokens, cost_usd)
                   VALUES ('codex', 'after-the-cut', 'after-the-cut', {at}, 'm', 100, 0, 9.0);",
                at = week_start + 2 * day
            ))
            .unwrap();
        assert_eq!(early, render(week_start + 6 * day + day / 2));
        assert_ne!(early, render(week_start + 8 * day));
        // Nothing of the cut is left on the connection.
        let n: i64 = store
            .conn
            .query_row("SELECT COUNT(*) FROM requests WHERE request_key = 'after-the-cut'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn the_month_projection_does_not_date_a_tool_first_used_this_month() {
        let store = panel_fixture();
        let mut p = page(&store, Window::All);
        let cur = p.spend.current.as_mut().expect("current month");
        assert!(cur.elapsed > 2.0);
        // One tool began two days ago, part-way through the month.
        cur.covered[0] = 2.0;
        // Whole days, so the projection does not give the time of the export.
        assert!(cur.elapsed.fract() != 0.0);
        let elapsed = (cur.elapsed - 1.0 / 12.0).ceil();
        Redaction::load(&store.conn, NOW)
            .unwrap()
            .apply(&mut p, &Window::ALL);
        let cur = p.spend.current.as_ref().unwrap();
        assert_eq!(cur.elapsed, elapsed);
        assert!(cur.covered.iter().all(|d| *d == elapsed));
    }

    #[test]
    fn all_cost_fields_are_rounded_independently_from_exact_totals() {
        let store = panel_fixture();
        let mut p = page(&store, Window::All);
        let exact_total = p.totals.total.estimated_cost_usd.unwrap();
        let exact_spend = p.spend_totals.clone();
        Redaction::load(&store.conn, NOW)
            .unwrap()
            .apply(&mut p, &Window::ALL);
        assert_eq!(p.totals.total.estimated_cost_usd, Some(exact_total.round()));
        assert_eq!(p.spend_totals.all.0, exact_spend.all.0.map(f64::round));
        let costs = p
            .projects
            .lines
            .iter()
            .map(|l| l.row.tokens.estimated_cost_usd)
            .chain(
                p.projects
                    .lines
                    .iter()
                    .flat_map(|l| l.tools.iter().map(|t| t.2)),
            )
            .chain(p.totals.by_tool.iter().map(|t| t.tokens.estimated_cost_usd))
            .chain(
                p.sessions
                    .longest
                    .iter()
                    .chain(&p.sessions.costliest)
                    .map(|s| s.cost_usd),
            )
            .chain(
                p.spend
                    .periods
                    .iter()
                    .flat_map(|p| p.cells.iter().map(|c| c.0)),
            )
            .chain(
                p.spend_totals
                    .rows
                    .iter()
                    .chain(&p.spend_totals.columns)
                    .map(|c| c.0),
            );
        assert!(costs.flatten().all(|c| c.fract() == 0.0));
        let html = html::render(&p);
        for suffix in html.split('$').skip(1) {
            let amount: String = suffix
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            assert!(!amount.contains('.'));
        }
        assert!(html.contains("Costs are estimates"));
        assert!(!html.contains("<section id=\"totals\""));
        assert!(html.contains("Estimated API cost"));
        assert!(html.contains("of input tokens were cache reads"));
    }

    #[test]
    fn habit_data_is_dropped_from_the_model_and_the_clock_from_the_labels() {
        let store = panel_fixture();
        let mut p = page(&store, Window::All);
        assert!(p.heatmap.is_some());
        assert!(p.now_label.contains(':'), "private pages keep the clock");
        let facts = p.facts.clone();
        let first_ms = facts.first_ts_ms.unwrap();
        let first_day = p.first_label.clone().unwrap();
        assert!(first_day.starts_with(|c: char| c.is_ascii_digit()));
        let private = html::render(&p);
        assert!(private.contains("<section id=\"activity\""));
        assert!(private.contains(&format!(" since {first_day}. ")));
        assert!(private.contains("Mon 00:00 to 01:00"));
        Redaction::load(&store.conn, NOW)
            .unwrap()
            .apply(&mut p, &Window::ALL);
        // Structural: there is no heatmap left for any template to draw.
        assert!(p.heatmap.is_none());
        assert_eq!(p.now_label, routes::date_label(NOW, &Local));
        assert!(p.tz_label.is_empty());
        assert_eq!(p.facts, facts);
        let first_month = routes::month_label(first_ms, &Local);
        assert_eq!(first_day.split_once(' ').unwrap().1, first_month);
        let html = html::render(&p);
        assert!(html.contains(&format!(" requests since {first_month}. ")));
        assert!(!html.contains(&first_day));
        assert!(html.contains(&format!(
            "in whole weeks to {}. Window: all time.",
            routes::date_label(NOW, &Local)
        )));
        assert!(html.contains("Costs are estimates at API list prices"));
        assert_eq!(crate::privacy::habit_findings(&html), [""; 0]);
        for gone in [
            "<section id=\"activity\"",
            "id=\"map\"",
            "id=\"readout\"",
            "00:00",
            "local time",
            "table.map",
        ] {
            assert!(!html.contains(gone), "{gone}");
        }
        // Weekly and monthly aggregates stay.
        assert!(html.contains("<section id=\"spend\""));
        assert!(html.contains("<th scope=\"row\">Aug 2026</th>"));
    }
}
