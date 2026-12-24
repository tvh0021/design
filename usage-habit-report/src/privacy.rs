//! Shared snapshot privacy matching. Errors never include private values.
use crate::serve::html;
use anyhow::{Result, bail};
use rusqlite::Connection;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

// The snapshot templates emit lowercase style/script tags with no attributes.
pub fn body_text(document: &str) -> String {
    let mut body = document.to_owned();
    for tag in ["style", "script"] {
        let opening = format!("<{tag}>");
        let closing = format!("</{tag}>");
        while let Some(start) = body.find(&opening) {
            let end = body[start + opening.len()..]
                .find(&closing)
                .expect("inline asset has no closing tag")
                + start
                + opening.len()
                + closing.len();
            body.replace_range(start..end, "");
        }
    }
    body
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

pub fn contains_whole_word(body: &str, candidate: &str) -> bool {
    body.char_indices().any(|(start, _)| {
        if !body[start..].starts_with(candidate) {
            return false;
        }
        let end = start + candidate.len();
        (start == 0 || !is_word(body.as_bytes()[start - 1]))
            && (end == body.len() || !is_word(body.as_bytes()[end]))
    })
}

pub fn word_candidate_matches(body: &str, candidate: &str, vocabulary: &BTreeSet<String>) -> bool {
    candidate.chars().count() >= 3
        && !vocabulary.contains(candidate)
        && contains_whole_word(body, candidate)
}

fn collect_words(vocabulary: &mut BTreeSet<String>, page: &str) {
    vocabulary.extend(
        body_text(page)
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .filter(|word| word.len() >= 3)
            .map(str::to_owned),
    );
}

/// Synthetic populated store whose non-fixed identifiers are <= 2 chars so
/// they never enter the >= 3-char word vocabulary; only template copy and
/// fixed domain constants (tools, window kinds, and `labels::KINDS`) are collected.
fn populated_template_store(now_ms: i64) -> Result<crate::store::Store> {
    const HOUR: i64 = 3_600_000;
    const DAY: i64 = 24 * HOUR;
    let store = crate::store::Store::open_in_memory()?;
    let old = now_ms - 40 * DAY;
    let mid = now_ms - 10 * DAY;
    let recent = now_ms - 2 * HOUR;
    store.conn.execute_batch(&format!(
        "INSERT INTO sources (id, tool, path) VALUES (1, 'codex', '/p/a');
         INSERT INTO sessions (tool, session_id, project, project_name, is_subagent, parent_session_id, label, user_turns, started_at_ms, ended_at_ms) VALUES
           ('claude-code', 's1', '/p/a', 'a', 0, NULL, 'debugging', 1, {old}, {recent}),
           ('claude-code', 's2', '/p/a', 'a', 1, 's1', 'debugging', 1, {recent}, {recent}),
           ('codex',       's3', '/p/a', 'a', 0, NULL, 'debugging', 1, {old}, {recent}),
           ('antigravity', 's4', '/p/b', 'b', 0, NULL, 'debugging', 1, {recent}, {recent});
         WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i + 1 FROM n WHERE i < 49)
         INSERT INTO requests (tool, request_key, session_id, is_subagent, source_id, ts_ms, model, canonical_model, input_tokens, output_tokens, cost_usd)
           SELECT 'claude-code', 'a' || i, 's1', 0, NULL, CASE WHEN i = 0 THEN {old} ELSE {recent} + i * 1000 END, 'm1', 'm1', 100, 50, 1.0 FROM n
           UNION ALL
           SELECT 'claude-code', 'b' || i, 's1', 0, NULL, {recent} + i * 1000, 'm2', 'm2', 100, 50, 1.0 FROM n
           UNION ALL
           SELECT 'codex',       'c' || i, 's3', 0, 1,    CASE WHEN i < 25 THEN {old} + i * 1000 ELSE {recent} + i * 1000 END, 'm3', 'm3', 100, 50, 1.0 FROM n
           UNION ALL
           SELECT 'codex',       'd' || i, 's3', 0, 1,    CASE WHEN i < 25 THEN {mid} + i * 1000 ELSE {recent} + i * 1000 END, 'm4', 'm4', 100, 50, 1.0 FROM n;
         INSERT INTO requests (tool, request_key, session_id, is_subagent, source_id, ts_ms, model, canonical_model, input_tokens, output_tokens, cost_usd) VALUES
           ('claude-code', 'e1', 's2', 1, NULL, {recent}, 'm5', 'm5', 100, 50, NULL),
           ('antigravity', 'f1', 's4', 0, NULL, {mid} - 2 * {HOUR} + 30000, 'm6', 'm6', 100, 50, 1.0),
           ('antigravity', 'f2', 's4', 0, NULL, {recent} + 1000, 'm6', 'm6', 100, 50, NULL);
         INSERT INTO limit_samples (source_id, tool, session_id, ts_ms, window, used_percent, resets_at_ms, kind, credits_balance) VALUES
           (1, 'codex', 's3', {old} - 1000,       'session', 0.0,   {old} + 5 * {HOUR},    'reading', 50.0),
           (1, 'codex', 's3', {old} + 60000,      'session', 100.0, {old} + 5 * {HOUR},    'reading', 40.0),
           (1, 'codex', 's3', {old} - 1000,       'weekly',  0.0,   {old} + 7 * {DAY},     'reading', 50.0),
           (1, 'codex', 's3', {old} + 60000,      'weekly',  100.0, {old} + 7 * {DAY},     'reading', 40.0),
           (1, 'codex', 's3', {mid} - 1000,       'session', 10.0,  {mid} + 5 * {HOUR},    'reading', 40.0),
           (1, 'codex', 's3', {recent} - 1000,    'session', 0.0,   {recent} + 5 * {HOUR}, 'reading', 40.0),
           (1, 'codex', 's3', {recent} + 60000,   'session', 100.0, {recent} + 5 * {HOUR}, 'reading', 35.0),
           (1, 'codex', 's3', {recent} - 1000,    'weekly',  0.0,   {recent} + 7 * {DAY},  'reading', 40.0),
           (1, 'codex', 's3', {recent} + 60000,   'weekly',  100.0, {recent} + 7 * {DAY},  'reading', 35.0);
         INSERT INTO live_limits (tool, account, pool, window, ts_ms, used_percent, resets_at_ms) VALUES
           ('antigravity', 'a1', 'P1', 'session', {mid} - 2 * {HOUR},       10.0, {mid} + 3 * {HOUR}),
           ('antigravity', 'a1', 'P1', 'session', {mid} - 2 * {HOUR} + 60000, 60.0, {mid} + 3 * {HOUR});"
    ))?;
    Ok(store)
}

/// Derive word exclusions from every public window and tool template,
/// covering both empty states and populated charts/disclosures without
/// consulting the user's `config.toml`.
pub fn template_vocabulary(now_ms: i64) -> Result<BTreeSet<String>> {
    let empty = crate::store::Store::open_in_memory()?;
    let mut vocabulary = crate::serve::snapshot::pseudonym_vocabulary(&empty.conn)?;
    let no_subs = BTreeMap::new();
    for (_, page) in crate::serve::snapshot::render_pages_with(
        &empty.conn,
        None,
        BTreeMap::new(),
        &no_subs,
        now_ms,
    )? {
        collect_words(&mut vocabulary, &page);
    }
    let populated = populated_template_store(now_ms)?;
    // Use synthetic <=2-char subscriptions so populated value charts, plan
    // lists, and footnotes render without pulling plan names from config.toml.
    let split = chrono::DateTime::from_timestamp_millis(now_ms - 10 * 86_400_000)
        .unwrap_or_default()
        .naive_utc();
    let mut subs: BTreeMap<String, Vec<crate::value::Plan>> = BTreeMap::new();
    subs.insert(
        "antigravity".into(),
        vec![
            crate::value::Plan {
                name: "P1".into(),
                monthly_usd: Some(20.0),
                paid_monthly_usd: Some(0.0),
                account: Some("a1".into()),
                account_aliases: vec![],
                label: None,
                from: None,
                until: Some(split),
                remote: false,
            },
            crate::value::Plan {
                name: "P1".into(),
                monthly_usd: Some(20.0),
                paid_monthly_usd: Some(0.0),
                account: Some("a1".into()),
                account_aliases: vec![],
                label: None,
                from: Some(split),
                until: None,
                remote: true,
            },
        ],
    );
    for (_, page) in crate::serve::snapshot::render_pages_with(
        &populated.conn,
        None,
        BTreeMap::new(),
        &subs,
        now_ms,
    )? {
        collect_words(&mut vocabulary, &page);
    }
    Ok(vocabulary)
}

/// Check every exported file, including inline assets, before publishing.
/// Public repo names and exact URLs bypass word checks only. Paths and IDs
/// remain forbidden throughout each file. Template words and caller-supplied
/// vocabulary are excluded only from word checks.
pub fn check(
    conn: &Connection,
    out: &Path,
    home: Option<&Path>,
    public_projects: &BTreeMap<String, String>,
    vocabulary: &BTreeSet<String>,
) -> Result<()> {
    let mut needles = BTreeSet::new();
    for column in [
        "cwd",
        "project",
        "session_id",
        "t3_thread_id",
        "display_title",
        "title",
        "t3_title",
    ] {
        let mut stmt = conn.prepare(&format!(
            "SELECT DISTINCT {column} FROM sessions WHERE {column} IS NOT NULL AND {column} != ''"
        ))?;
        for value in stmt.query_map([], |r| r.get::<_, String>(0))? {
            let value = value?;
            if matches!(column, "title" | "t3_title" | "display_title")
                && value.chars().count() < 12
            {
                continue;
            }
            needles.insert(html::esc(&value));
            needles.insert(value);
        }
    }
    if let Some(home) = home.filter(|p| !p.as_os_str().is_empty()) {
        let home = home.to_string_lossy().into_owned();
        needles.insert(html::esc(&home));
        needles.insert(home);
    }
    for entry in walkdir::WalkDir::new(out) {
        let entry = entry?;
        if !entry.file_type().is_file() {
            continue;
        }
        let body = std::fs::read_to_string(entry.path())?;
        if needles.iter().any(|candidate| body.contains(candidate)) {
            bail!("privacy guard failed: private store value found in export");
        }
        if let Some(found) = habit_findings(&body).first() {
            bail!("privacy guard failed: habit data found in export ({found})");
        }
        if without_public_urls(&body, public_projects).contains("https://") {
            bail!("privacy guard failed: unapproved external URL found in export");
        }
    }
    let mut vocabulary = vocabulary.clone();
    vocabulary.extend(template_vocabulary(crate::scan::now_ms())?);
    vocabulary.extend(crate::serve::snapshot::pseudonym_vocabulary(conn)?);
    if audit(conn, out, &vocabulary, public_projects)?
        .iter()
        .any(|count| count.matches > 0)
    {
        bail!("privacy guard failed: private store value found in export");
    }
    Ok(())
}

/// Counts from the original snapshot audit, including project-word checks.
/// The supplied vocabulary keeps common page words out of the word audit.
pub struct AuditCount {
    pub category: &'static str,
    pub candidates: usize,
    pub skipped_short: usize,
    pub vocabulary_words: usize,
    pub matches: usize,
    pub word_match: bool,
}

fn without_public_urls(body: &str, public_projects: &BTreeMap<String, String>) -> String {
    let mut text = body.to_owned();
    for url in public_projects.values() {
        text = text.replace(&html::esc(url), "").replace(url, "");
    }
    text
}

pub fn audit(
    conn: &Connection,
    out: &Path,
    vocabulary: &BTreeSet<String>,
    public_projects: &BTreeMap<String, String>,
) -> Result<Vec<AuditCount>> {
    // Exact categories retain whole-file raw and escaped substring checks.
    // Word categories use body text, a minimum length, and the supplied vocabulary.
    let columns = [
        ("session_id", "session_id", false),
        ("t3_thread_id", "t3_thread_id", false),
        ("project", "project_path", false),
        ("project", "project_folder", true),
        ("project_name", "project_name", true),
        ("title", "title", true),
        ("display_title", "display_title", false),
        ("cwd", "cwd", false),
        ("t3_title", "t3_title", false),
    ];
    let mut categories = Vec::new();
    for (column, category, word_match) in columns {
        let mut stmt = conn.prepare(&format!(
            "SELECT DISTINCT {column} FROM sessions WHERE {column} IS NOT NULL AND {column} != ''"
        ))?;
        let values: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let mut needles = BTreeSet::new();
        for value in values {
            if matches!(column, "title" | "t3_title" | "display_title")
                && value.chars().count() < 12
            {
                continue;
            }
            let value = if column == "title" || column == "t3_title" {
                value.chars().take(20).collect::<String>()
            } else if category == "project_folder" {
                let Some(name) = Path::new(&value).file_name().and_then(|s| s.to_str()) else {
                    continue;
                };
                name.to_owned()
            } else {
                value
            };
            if word_match
                && public_projects
                    .values()
                    .any(|url| crate::public_projects::name(url) == value)
            {
                continue;
            }
            needles.insert(html::esc(&value));
            needles.insert(value);
        }
        categories.push((category, needles, word_match));
    }
    let mut matches = vec![0usize; categories.len()];
    for entry in walkdir::WalkDir::new(out) {
        let entry = entry?;
        if !entry.file_type().is_file() {
            continue;
        }
        let body = std::fs::read_to_string(entry.path())?;
        let text = body_text(&without_public_urls(&body, public_projects));
        for (i, (_, needles, word_match)) in categories.iter().enumerate() {
            matches[i] += needles
                .iter()
                .filter(|candidate| {
                    if *word_match {
                        word_candidate_matches(&text, candidate, vocabulary)
                    } else {
                        body.contains(candidate.as_str())
                    }
                })
                .count();
        }
    }
    Ok(categories
        .into_iter()
        .zip(matches)
        .map(|((category, needles, word_match), matches)| AuditCount {
            category,
            candidates: needles.len(),
            skipped_short: needles
                .iter()
                .filter(|s| word_match && s.chars().count() < 3)
                .count(),
            vocabulary_words: needles
                .iter()
                .filter(|s| word_match && s.chars().count() >= 3 && vocabulary.contains(*s))
                .count(),
            matches,
            word_match,
        })
        .collect())
}

// ---------------------------------------------------------------------------
// Habit data: nothing finer than one week

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
const WEEKDAY_WORDS: [&str; 14] = [
    "Mon",
    "Tue",
    "Wed",
    "Thu",
    "Fri",
    "Sat",
    "Sun",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
];
/// Markup and copy that only the weekday-by-hour activity map produces.
const ACTIVITY_MARKERS: [&str; 9] = [
    "id=\"activity\"",
    "id=\"map\"",
    "class=\"map\"",
    "data-readout",
    "hour-bar",
    "day-bar",
    "Peak slot",
    "busiest hour",
    "by weekday",
];

/// Whether `text` holds a clock time such as `09:20` or `7:05`: one or two
/// digits, a colon, two digits, with no digit on either side.
fn has_clock_time(text: &str) -> bool {
    let b = text.as_bytes();
    (0..b.len()).any(|i| {
        if b[i] != b':' || i == 0 || i + 2 >= b.len() {
            return false;
        }
        let digits_before = b[..i]
            .iter()
            .rev()
            .take_while(|c| c.is_ascii_digit())
            .count();
        let boundary_before = b[..i - digits_before]
            .last()
            .is_none_or(|c| !c.is_ascii_alphanumeric() && *c != b'.');
        (1..=2).contains(&digits_before)
            && boundary_before
            && b[i + 1].is_ascii_digit()
            && b[i + 2].is_ascii_digit()
            && b.get(i + 3).is_none_or(|c| !c.is_ascii_digit())
    })
}

/// Day numbers (days since year 0, 365-day years) of every calendar date in
/// `text`: `16 Dec`, `16 Dec 2026` and `2026-12-16`. A date with no year gets
/// year 0, so only its place in the year counts.
fn day_dates(text: &str) -> Vec<i64> {
    const BEFORE: [i64; 12] = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
    let b = text.as_bytes();
    let num = |from: usize, len: usize| -> Option<i64> {
        let s = text.get(from..from + len)?;
        s.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| s.parse().ok())?
    };
    let mut out = Vec::new();
    for i in 0..b.len() {
        if !b[i].is_ascii_digit() || (i > 0 && b[i - 1].is_ascii_alphanumeric()) {
            continue;
        }
        // 2026-12-16
        if let (Some(y), Some(m), Some(d)) = (num(i, 4), num(i + 5, 2), num(i + 8, 2))
            && b.get(i + 4) == Some(&b'-')
            && b.get(i + 7) == Some(&b'-')
            && b.get(i + 10).is_none_or(|c| !c.is_ascii_digit())
            && (1..=12).contains(&m)
            && (1..=31).contains(&d)
        {
            out.push(y * 365 + BEFORE[m as usize - 1] + d);
            continue;
        }
        // 16 Dec, 16 Dec 2026
        let len = if b.get(i + 1).is_some_and(u8::is_ascii_digit) {
            2
        } else {
            1
        };
        let (Some(d), Some(name)) = (num(i, len), text.get(i + len + 1..i + len + 4)) else {
            continue;
        };
        let Some(m) = MONTHS.iter().position(|k| *k == name) else {
            continue;
        };
        if b[i + len] != b' '
            || !(1..=31).contains(&d)
            || b.get(i + len + 4).is_some_and(u8::is_ascii_alphanumeric)
        {
            continue;
        }
        let year = (b.get(i + len + 4) == Some(&b' '))
            .then(|| num(i + len + 5, 4))
            .flatten()
            .unwrap_or(0);
        out.push(year * 365 + BEFORE[m] + d);
    }
    out
}

/// Whether two of the dates in one chart or table sit less than a week apart,
/// which makes it a per-day series. Dates without a year compare by their
/// place in the year, across the new year too.
fn has_daily_series(chunk: &str) -> bool {
    let dates = day_dates(chunk);
    dates.iter().enumerate().any(|(i, a)| {
        dates[i + 1..].iter().any(|b| {
            let gap = if *a < 366 || *b < 366 {
                let g = (a % 365 - b % 365).abs();
                g.min(365 - g)
            } else {
                (a - b).abs()
            };
            (1..7).contains(&gap)
        })
    })
}

/// Habit data in one exported document, as short fixed descriptions that
/// never quote the page. The public snapshot may hold weekly and monthly
/// totals and other aggregates, and nothing that resolves usage by hour of
/// day, by weekday, or by single day:
///
/// - the weekday-by-hour activity map, its sentence and its readout;
/// - a weekday name or a clock time anywhere in the markup;
/// - a table or chart whose dates are less than a week apart.
///
/// Inline styles and scripts are not data and are skipped.
pub fn habit_findings(document: &str) -> Vec<&'static str> {
    let body = body_text(document);
    let mut found = Vec::new();
    if ACTIVITY_MARKERS.iter().any(|m| body.contains(m)) {
        found.push("activity map");
    }
    if WEEKDAY_WORDS.iter().any(|w| contains_whole_word(&body, w)) {
        found.push("weekday label");
    }
    if has_clock_time(&body) {
        found.push("hour-of-day label");
    }
    for (open, close) in [("<table", "</table>"), ("<svg", "</svg>")] {
        let mut rest = body.as_str();
        while let Some(start) = rest.find(open) {
            let end = rest[start..]
                .find(close)
                .map_or(rest.len(), |e| start + e + close.len());
            if has_daily_series(&rest[start..end]) {
                found.push("per-day series");
                break;
            }
            rest = &rest[end..];
        }
    }
    found.dedup();
    found
}

#[cfg(test)]
mod habit_tests {
    use super::*;

    #[test]
    fn clock_times_weekdays_and_daily_series_are_found() {
        assert!(has_clock_time("to 09:20, local"));
        assert!(has_clock_time("Mon 7:05"));
        assert!(has_clock_time("UTC-05:00"));
        for clean in ["flex:12.00", "width:45.0%", "ratio 3:1", "v1.2:30", "12:345", "a:12"] {
            assert!(!has_clock_time(clean), "{clean}");
        }
        assert_eq!(day_dates("from 9 Dec, 16 Dec 2026 and 2026-12-16, 40 Dec, 3 Decks"), [
            343,
            2026 * 365 + 350,
            2026 * 365 + 350
        ]);
        // Weekly labels are a week apart; daily ones are not.
        assert!(!has_daily_series("<td>from 2 Dec</td><td>from 9 Dec</td><td>from 16 Dec</td>"));
        assert!(!has_daily_series("<td>from 23 Dec</td><td>from 30 Dec</td><td>from 6 Jan</td>"));
        assert!(has_daily_series("<td>9 Dec</td><td>10 Dec</td>"));
        assert!(has_daily_series("<td>30 Dec</td><td>2 Jan</td>"));
        assert!(has_daily_series("<td>2026-12-09</td><td>2026-12-12</td>"));

        assert_eq!(habit_findings("<body><p>4 weeks to 16 Dec 2026.</p></body>"), [""; 0]);
        assert_eq!(
            habit_findings("<style>.x{a:12:30}</style><body><section id=\"activity\"></section></body>"),
            ["activity map"]
        );
        assert_eq!(habit_findings("<body>Generated Wed 16 Dec</body>"), ["weekday label"]);
        assert_eq!(habit_findings("<body>Wednesday</body>"), ["weekday label"]);
        assert_eq!(habit_findings("<body>Wedge Sunset Monitor</body>"), [""; 0]);
        assert_eq!(habit_findings("<body title=\"at 23:00\"></body>"), ["hour-of-day label"]);
        assert_eq!(
            habit_findings("<body><table><tr><th>9 Dec 2026</th><th>11 Dec 2026</th></tr></table></body>"),
            ["per-day series"]
        );
        // Plan dates in prose are not a series; a table of weeks is not daily.
        assert_eq!(
            habit_findings("<body><p>from 9 Dec 2026, until 10 Dec 2026</p><table><tr><th>from 2 Dec</th><th>from 9 Dec</th></tr></table></body>"),
            [""; 0]
        );
    }

    /// The one full date a public page may state is the day it was generated.
    fn exact_dates_except(page: &str, generated: &str) -> Vec<i64> {
        day_dates(&body_text(page).replace(generated, ""))
            .into_iter()
            .filter(|d| *d >= 1000 * 365)
            .collect()
    }

    /// The guard the publish step runs: every page of a generated public
    /// snapshot is free of habit data, and the same store's private pages are
    /// not, so the check is known to see what it forbids.
    #[test]
    fn generated_public_snapshot_holds_nothing_finer_than_a_week() {
        let now = 1_797_400_000_000i64;
        let store = populated_template_store(now).unwrap();
        let subs = crate::config::parse(
            "[subscriptions]\ncodex = 20 \"P1\" until=2026-12-04\ncodex = 40 \"P2\" from=2026-12-05",
        )
            .unwrap()
            .subscriptions;
        let pages = crate::serve::snapshot::render_pages_with(
            &store.conn,
            None,
            BTreeMap::new(),
            &subs,
            now,
        )
        .unwrap();
        assert_eq!(pages.len(), 17);
        // The one date is the Sunday that closes the last whole week.
        let closed = crate::value::week_close(now, &chrono::Local);
        let generated = crate::serve::routes::date_label(closed, &chrono::Local);
        for (name, page) in &pages {
            assert!(page.contains(&format!("in whole weeks to {generated}.")), "{name}");
            assert_eq!(exact_dates_except(page, &generated), [0i64; 0], "{name}");
            assert_eq!(habit_findings(page), [""; 0], "{name}");
            for marker in [
                "<section id=\"activity\"",
                "id=\"map\"",
                "id=\"readout\"",
                "Runs averaged",
                "local time",
                "UTC",
            ] {
                assert!(!page.contains(marker), "{name} holds {marker}");
            }
        }
        // The weekly spend chart and the monthly history are still there.
        let index = &pages.iter().find(|p| p.0 == "index.html").unwrap().1;
        assert!(index.contains("<section id=\"spend\""));
        assert!(index.contains("Exact weekly figures"));
        let value = &pages.iter().find(|p| p.0 == "value.html").unwrap().1;
        assert!(value.contains("Monthly history"));
        // Plans print as they are counted, in whole months: the change of
        // 5 Dec counts from the first, so P1 reads as ending with November.
        assert!(value.contains("until Nov 2026"));
        assert!(value.contains("from Dec 2026"));
        // The pace always spans the full 28 days, so no tool is marked as
        // short of them: a shorter span would date its first use.
        assert!(!value.contains("under 28d"));
        // Nothing is stated for one stretch of hours or days.
        assert!(!value.contains("&ge; $"));

        // Negative control: the private pages of this store do hold habit data.
        let tz = chrono::FixedOffset::west_opt(5 * 3600).unwrap();
        let private = crate::serve::routes::load_page_with(
            &store.conn,
            crate::serve::routes::Params::default(),
            &subs,
            now,
            &tz,
            None,
            crate::value::Detail::Exact,
        )
        .unwrap();
        let found = habit_findings(&crate::serve::html::render(&private));
        for kind in ["activity map", "weekday label", "hour-of-day label"] {
            assert!(found.contains(&kind), "private page lacks {kind}");
        }
        let value = crate::serve::routes::load_value_page_with(
            &store.conn,
            &subs,
            now,
            &tz,
            None,
            crate::value::Detail::Exact,
        )
        .unwrap();
        let html = crate::serve::value_html::render(&value);
        assert!(html.contains("Runs averaged"));
        let found = habit_findings(&html);
        assert!(found.contains(&"hour-of-day label"), "{found:?}");
        assert!(found.contains(&"weekday label"), "{found:?}");
    }
}
