//! Claude Code transcript parsing.
//!
//! Layout under `~/.claude/projects/`:
//! - `<project>/<session-uuid>.jsonl` is a top-level session; its id is the file stem.
//! - `<project>/<session-uuid>/subagents/agent-<id>.jsonl` is a subagent transcript.
//!   Its records carry `sessionId` = the parent session uuid (same as the folder
//!   name) plus an `agentId`; a sibling `agent-<id>.meta.json` holds `agentType`.
//!
//! Claude Code writes one `assistant` record per content block, each repeating
//! the message's `usage` (output counts grow while streaming). Requests are
//! therefore keyed by `message.id` and merged by MAX.

use crate::labels;
use crate::store::{LimitSample, RequestRow};
use serde::Deserialize;
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub const TOOL: &str = "claude-code";
pub const TITLE_MAX_CHARS: usize = 120;

/// The account fingerprint `ai-usage` prints for a Claude Code login: the first
/// 12 hex digits of sha256("claude:<accountUuid>:<organizationUuid>").
pub fn account_fingerprint(account_uuid: &str, organization_uuid: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(format!("claude:{account_uuid}:{organization_uuid}").as_bytes())
        .iter()
        .take(6)
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Resolve the Claude Code account fingerprint for a `projects/` root from its
/// paired `.claude.json` (`~/.claude.json` for `~/.claude`, else `<dir>/.claude.json`).
pub fn account_for_projects_dir(projects_root: &Path) -> Option<String> {
    let config_dir = projects_root.parent()?;
    let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let default_dir = std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".claude"));
    let is_default = default_dir
        .as_deref()
        .is_some_and(|d| canon(d) == canon(config_dir));
    let meta_path = if is_default {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".claude.json"))?
    } else {
        config_dir.join(".claude.json")
    };
    let text = std::fs::read_to_string(meta_path).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    let account = &json["oauthAccount"];
    let uid = account["accountUuid"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    // Match `ai-usage` (`cli/ai-usage/src/providers.rs`) verbatim without trimming org UUID.
    let org = account["organizationUuid"].as_str().unwrap_or("");
    Some(account_fingerprint(uid, org))
}

/// User records that are not typed by a person: slash-command plumbing and
/// harness notifications. They never become the title and do not count as turns.
const INJECTED_PREFIXES: &[&str] = &[
    "<local-command",
    "<command-name",
    "<command-message",
    "<task-notification",
];

/// Client-generated assistant messages (errors, interrupts); not API calls.
const SYNTHETIC_MODEL: &str = "<synthetic>";

/// Where a transcript sits in the session tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptKind {
    pub session_id: String,
    pub is_subagent: bool,
    pub parent_session_id: Option<String>,
}

/// Classify a `.jsonl` path found under the projects root.
pub fn classify(root: &Path, path: &Path) -> Option<TranscriptKind> {
    if path.extension()? != "jsonl" {
        return None;
    }
    let stem = path.file_stem()?.to_str()?.to_string();
    let rel = path.strip_prefix(root).ok()?;
    let depth = rel.components().count();
    if depth <= 2 {
        // <project>/<session>.jsonl (or a stray file directly under root)
        return Some(TranscriptKind {
            session_id: stem,
            is_subagent: false,
            parent_session_id: None,
        });
    }
    // Nested: `<project>/<parent-session>/subagents/agent-<id>.jsonl`. The
    // folder under the project is the parent session id; the records'
    // `sessionId` carries the same value.
    let parent = rel
        .components()
        .nth(1)
        .and_then(|c| c.as_os_str().to_str())
        .map(str::to_string);
    Some(TranscriptKind {
        session_id: stem,
        is_subagent: true,
        parent_session_id: parent,
    })
}

/// `agentType` from the `agent-<id>.meta.json` next to a subagent transcript.
pub fn read_agent_type(transcript: &Path) -> Option<String> {
    #[derive(Deserialize)]
    struct Meta {
        #[serde(rename = "agentType")]
        agent_type: Option<String>,
    }
    let meta: PathBuf = transcript.with_extension("meta.json");
    let bytes = std::fs::read(meta).ok()?;
    serde_json::from_slice::<Meta>(&bytes).ok()?.agent_type
}

#[derive(Deserialize)]
struct Record<'a> {
    #[serde(rename = "type", borrow)]
    kind: Option<Cow<'a, str>>,
    #[serde(borrow)]
    timestamp: Option<Cow<'a, str>>,
    cwd: Option<String>,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    effort: Option<serde_json::Value>,
    #[serde(rename = "isMeta")]
    is_meta: Option<bool>,
    #[serde(rename = "isCompactSummary")]
    is_compact_summary: Option<bool>,
    uuid: Option<String>,
    #[serde(borrow)]
    message: Option<Message<'a>>,
    #[serde(rename = "apiErrorParams")]
    api_error_params: Option<ApiErrorParams>,
}

/// Claude Code writes a synthetic assistant record when the API refuses a
/// request; `rate_limit_info` says which subscription window was exhausted.
#[derive(Deserialize)]
struct ApiErrorParams {
    rate_limit_info: Option<RateLimitInfo>,
}

#[derive(Deserialize)]
struct RateLimitInfo {
    status: Option<String>,
    /// Epoch seconds.
    #[serde(rename = "resetsAt")]
    resets_at: Option<i64>,
    #[serde(rename = "rateLimitType")]
    rate_limit_type: Option<String>,
}

#[derive(Deserialize)]
struct Message<'a> {
    id: Option<String>,
    model: Option<String>,
    usage: Option<Usage>,
    #[serde(borrow)]
    content: Option<&'a RawValue>,
}

#[derive(Deserialize, Default)]
struct Usage {
    input_tokens: Option<i64>,
    cache_read_input_tokens: Option<i64>,
    cache_creation_input_tokens: Option<i64>,
    output_tokens: Option<i64>,
}

#[derive(Deserialize)]
struct Block {
    #[serde(rename = "type")]
    kind: Option<String>,
    text: Option<String>,
}

/// Everything learned from a run of lines of one transcript.
#[derive(Debug, Default)]
pub struct Chunk {
    /// Requests in first-seen order, already merged by `request_key`.
    pub requests: Vec<RequestRow>,
    index: HashMap<String, usize>,
    pub title: Option<String>,
    /// Task kind of the opening prompt (see `labels`); the prompt is not kept.
    pub label: Option<&'static str>,
    pub cwd: Option<String>,
    /// `sessionId` field seen in the records (parent id for subagents).
    pub record_session_id: Option<String>,
    pub events: Vec<(i64, i64)>,
    /// Moments a subscription window was found exhausted.
    pub limits: Vec<LimitSample>,
    pub started_at_ms: Option<i64>,
    pub ended_at_ms: Option<i64>,
    pub user_turns: i64,
    pub bad_lines: u64,
}

impl Chunk {
    /// Feed one complete line (without the trailing newline).
    pub fn push_line(&mut self, line: &[u8]) {
        let line = trim_ascii(line);
        if line.is_empty() {
            return;
        }
        let rec: Record = match serde_json::from_slice(line) {
            Ok(r) => r,
            Err(_) => {
                self.bad_lines += 1;
                return;
            }
        };
        let ts_ms = rec.timestamp.as_deref().and_then(parse_ts_ms);
        if let Some(t) = ts_ms {
            self.events.push((t, t));
            self.started_at_ms = Some(self.started_at_ms.map_or(t, |s| s.min(t)));
            self.ended_at_ms = Some(self.ended_at_ms.map_or(t, |e| e.max(t)));
        }
        match rec.kind.as_deref() {
            Some("assistant") => self.push_assistant(rec, ts_ms),
            Some("user") => self.push_user(rec, ts_ms),
            _ => {}
        }
    }

    fn touch(&mut self, ts_ms: Option<i64>, cwd: Option<String>, sid: Option<String>) {
        if let Some(t) = ts_ms {
            self.started_at_ms = Some(self.started_at_ms.map_or(t, |s| s.min(t)));
            self.ended_at_ms = Some(self.ended_at_ms.map_or(t, |e| e.max(t)));
        }
        if self.cwd.is_none() {
            self.cwd = cwd.filter(|c| !c.is_empty());
        }
        if self.record_session_id.is_none() {
            self.record_session_id = sid;
        }
    }

    fn push_assistant(&mut self, rec: Record, ts_ms: Option<i64>) {
        if let (Some(info), Some(ts)) =
            (rec.api_error_params.and_then(|p| p.rate_limit_info), ts_ms)
        {
            self.push_rate_limit(info, ts);
        }
        let Some(msg) = rec.message else { return };
        if msg.model.as_deref() == Some(SYNTHETIC_MODEL) {
            return;
        }
        let Some(usage) = msg.usage else { return };
        // A request needs a time; a usage record without one is unusable.
        let Some(ts) = ts_ms else {
            self.bad_lines += 1;
            return;
        };
        let Some(key) = msg.id.or(rec.uuid) else {
            self.bad_lines += 1;
            return;
        };
        self.touch(ts_ms, rec.cwd, rec.session_id);
        let row = RequestRow {
            request_key: key,
            ts_ms: ts,
            model: msg.model.filter(|m| !m.is_empty()),
            effort: rec.effort.and_then(|v| v.as_str().map(str::to_string)),
            input_tokens: usage.input_tokens.unwrap_or(0),
            cache_read_input_tokens: usage.cache_read_input_tokens.unwrap_or(0),
            cache_creation_input_tokens: usage.cache_creation_input_tokens.unwrap_or(0),
            output_tokens: usage.output_tokens.unwrap_or(0),
        };
        match self.index.get(&row.request_key) {
            Some(&i) => merge_max(&mut self.requests[i], row),
            None => {
                self.index
                    .insert(row.request_key.clone(), self.requests.len());
                self.requests.push(row);
            }
        }
    }

    /// Only a rejection says anything exact: the window was at 100 %.
    fn push_rate_limit(&mut self, info: RateLimitInfo, ts_ms: i64) {
        if info.status.as_deref() != Some("rejected") {
            return;
        }
        let window = match info.rate_limit_type.as_deref() {
            Some("five_hour") => "session",
            Some("seven_day") => "weekly",
            _ => return,
        };
        self.limits.push(LimitSample {
            ts_ms,
            window,
            used_percent: 100.0,
            resets_at_ms: info.resets_at.map(|s| s * 1000),
            kind: "rejected",
            credits_balance: None,
            account: None,
        });
    }

    fn push_user(&mut self, rec: Record, ts_ms: Option<i64>) {
        let is_meta = rec.is_meta == Some(true) || rec.is_compact_summary == Some(true);
        let content = rec.message.as_ref().and_then(|m| m.content);
        self.touch(ts_ms, rec.cwd, rec.session_id);
        if is_meta {
            return;
        }
        let Some(text) = content.and_then(prompt_text) else {
            return;
        };
        let trimmed = text.trim_start();
        if INJECTED_PREFIXES.iter().any(|p| trimmed.starts_with(p)) {
            return;
        }
        self.user_turns += 1;
        if self.title.is_none() {
            self.title = make_title(trimmed);
            if self.title.is_some() {
                self.label = Some(labels::classify(trimmed));
            }
        }
    }
}

/// Text a person typed, if this user content is a prompt (not a tool result).
fn prompt_text(raw: &RawValue) -> Option<String> {
    let s = raw.get();
    match s.as_bytes().first()? {
        b'"' => serde_json::from_str::<String>(s).ok(),
        b'[' => {
            let blocks: Vec<Block> = serde_json::from_str(s).ok()?;
            if blocks
                .iter()
                .any(|b| b.kind.as_deref() == Some("tool_result"))
            {
                return None;
            }
            blocks
                .into_iter()
                .find(|b| b.kind.as_deref() == Some("text"))
                .and_then(|b| b.text)
        }
        _ => None,
    }
}

/// First non-empty line, cut to `TITLE_MAX_CHARS` characters.
pub fn make_title(text: &str) -> Option<String> {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    Some(line.chars().take(TITLE_MAX_CHARS).collect())
}

fn merge_max(a: &mut RequestRow, b: RequestRow) {
    a.input_tokens = a.input_tokens.max(b.input_tokens);
    a.cache_read_input_tokens = a.cache_read_input_tokens.max(b.cache_read_input_tokens);
    a.cache_creation_input_tokens = a
        .cache_creation_input_tokens
        .max(b.cache_creation_input_tokens);
    a.output_tokens = a.output_tokens.max(b.output_tokens);
    if a.model.is_none() {
        a.model = b.model;
    }
    if a.effort.is_none() {
        a.effort = b.effort;
    }
}

pub fn parse_ts_ms(s: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.timestamp_millis())
}

fn trim_ascii(mut b: &[u8]) -> &[u8] {
    while let [rest @ .., last] = b {
        if last.is_ascii_whitespace() {
            b = rest;
        } else {
            break;
        }
    }
    b
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_is_first_nonempty_line_capped() {
        assert_eq!(
            make_title("\n  hello world \nsecond"),
            Some("hello world".into())
        );
        let long = "x".repeat(300);
        assert_eq!(make_title(&long).unwrap().chars().count(), TITLE_MAX_CHARS);
        assert_eq!(make_title("  \n "), None);
    }

    #[test]
    fn streaming_duplicates_merge_by_max() {
        let mut c = Chunk::default();
        let l1 = br#"{"type":"assistant","timestamp":"2026-01-01T00:00:00.000Z","message":{"id":"m1","model":"claude-x","usage":{"input_tokens":3,"cache_read_input_tokens":10,"cache_creation_input_tokens":5,"output_tokens":2}}}"#;
        let l2 = br#"{"type":"assistant","timestamp":"2026-01-01T00:00:01.000Z","message":{"id":"m1","model":"claude-x","usage":{"input_tokens":3,"cache_read_input_tokens":10,"cache_creation_input_tokens":5,"output_tokens":40}}}"#;
        c.push_line(l1);
        c.push_line(l2);
        assert_eq!(c.requests.len(), 1);
        assert_eq!(c.requests[0].output_tokens, 40);
        assert_eq!(c.requests[0].cache_creation_input_tokens, 5);
    }

    #[test]
    fn injected_user_records_are_not_prompts() {
        let mut c = Chunk::default();
        c.push_line(br#"{"type":"user","message":{"role":"user","content":"<command-name>/clear</command-name>"}}"#);
        c.push_line(br#"{"type":"user","message":{"role":"user","content":"<local-command-stdout></local-command-stdout>"}}"#);
        c.push_line(br#"{"type":"user","isMeta":true,"message":{"role":"user","content":"meta"}}"#);
        c.push_line(br#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"x"}]}}"#);
        assert_eq!(c.user_turns, 0);
        assert_eq!(c.title, None);
        c.push_line(br#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"real ask\nmore"}]}}"#);
        assert_eq!(c.user_turns, 1);
        assert_eq!(c.title.as_deref(), Some("real ask"));
    }

    #[test]
    fn rejected_requests_record_an_exhausted_window() {
        let mut c = Chunk::default();
        c.push_line(br#"{"type":"assistant","timestamp":"2026-10-21T10:48:57.052Z","message":{"id":"e1","model":"<synthetic>","usage":{"input_tokens":0,"output_tokens":0}},"apiErrorParams":{"rate_limit_info":{"status":"rejected","resetsAt":1792592400,"rateLimitType":"five_hour"}}}"#);
        c.push_line(br#"{"type":"assistant","timestamp":"2026-10-21T10:49:00.000Z","message":{"id":"e2","model":"<synthetic>"},"apiErrorParams":{"rate_limit_info":{"status":"allowed_warning","resetsAt":1792592400,"rateLimitType":"seven_day"}}}"#);
        c.push_line(br#"{"type":"assistant","timestamp":"2026-10-21T10:49:01.000Z","message":{"id":"e3","model":"<synthetic>"},"apiErrorParams":{"rate_limit_info":{"status":"rejected","resetsAt":1793000000,"rateLimitType":"seven_day"}}}"#);
        assert!(c.requests.is_empty(), "synthetic records are not requests");
        assert_eq!(
            c.limits,
            vec![
                LimitSample {
                    ts_ms: 1_792_579_737_052,
                    window: "session",
                    used_percent: 100.0,
                    resets_at_ms: Some(1_792_592_400_000),
                    kind: "rejected",
                    credits_balance: None,
                    account: None,
                },
                LimitSample {
                    ts_ms: 1_792_579_741_000,
                    window: "weekly",
                    used_percent: 100.0,
                    resets_at_ms: Some(1_793_000_000_000),
                    kind: "rejected",
                    credits_balance: None,
                    account: None,
                },
            ]
        );
    }

    #[test]
    fn bad_lines_are_counted_not_fatal() {
        let mut c = Chunk::default();
        c.push_line(b"{not json");
        c.push_line(b"");
        assert_eq!(c.bad_lines, 1);
    }

    #[test]
    fn account_fingerprint_reads_custom_claude_home_and_backfills_sessions() {
        let tmp = tempfile::tempdir().unwrap();
        let custom = tmp.path().join("claude_alt");
        let projects = custom.join("projects/demo");
        std::fs::create_dir_all(&projects).unwrap();
        std::fs::write(
            custom.join(".claude.json"),
            r#"{"oauthAccount":{"accountUuid":"acct-1","organizationUuid":"org-2"}}"#,
        )
        .unwrap();
        let expected = account_fingerprint("acct-1", "org-2");
        assert_eq!(account_for_projects_dir(&custom.join("projects")), Some(expected.clone()));
        let transcript = projects.join("sess-1.jsonl");
        std::fs::write(
            &transcript,
            "{\"type\":\"assistant\",\"timestamp\":\"2026-12-10T04:00:00.000Z\",\"message\":{\"id\":\"m1\",\"model\":\"claude-opus-5-5\",\"usage\":{\"input_tokens\":10,\"output_tokens\":5}}}\n",
        )
        .unwrap();
        let mut store = crate::store::Store::open_in_memory().unwrap();
        // First scan with no account, then scan with discovered account: backfill fills NULL.
        crate::scan::scan_claude_with_account(&mut store, &custom.join("projects"), None).unwrap();
        let before: Option<String> = store
            .conn
            .query_row("SELECT account FROM sessions WHERE session_id = 'sess-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(before, None);
        crate::scan::scan_claude(&mut store, &custom.join("projects")).unwrap();
        let after: Option<String> = store
            .conn
            .query_row("SELECT account FROM sessions WHERE session_id = 'sess-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(after.as_deref(), Some(expected.as_str()));
    }
}
