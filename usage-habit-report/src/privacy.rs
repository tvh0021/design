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
