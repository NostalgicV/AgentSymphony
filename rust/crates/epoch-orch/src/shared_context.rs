use std::collections::HashSet;
use std::sync::OnceLock;

use regex::Regex;
use serde_json::{json, Value};

pub const SHARED_BOARD_MAX_CHARS: usize = 3600;
pub const SHARED_BOARD_MAX_ENTRIES: usize = 8;
pub const SHARED_ENTRY_BRIEF_MAX_CHARS: usize = 120;
pub const SHARED_ENTRY_SUMMARY_MAX_CHARS: usize = 460;
pub const SHARED_ENTRY_MAX_FILES: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedContextEntry {
    pub run_id: String,
    pub agent_id: String,
    pub agent_name: String,
    pub capability: String,
    pub cwd: String,
    pub status: String,
    pub brief: String,
    pub summary: String,
    pub files: Vec<String>,
    pub completed_at: String,
}

fn trim_chars(input: &str, max_chars: usize) -> String {
    let flat = input.split_whitespace().collect::<Vec<_>>().join(" ");
    let count = flat.chars().count();
    if count <= max_chars {
        return flat;
    }
    let head: String = flat.chars().take(max_chars).collect();
    format!("{head}…")
}

/// Compact specialist summary for the shared board:
/// - Strips verbose `[Label](file:///...)` Markdown link targets down to `Label`
/// - Removes noisy horizontal rules / table divider lines
/// - Preserves readable line breaks instead of flattening everything into one wall of text
fn clean_summary_for_shared_board(input: &str, max_chars: usize) -> String {
    static MD_FILE_LINK_RE: OnceLock<Regex> = OnceLock::new();
    static TABLE_DIV_RE: OnceLock<Regex> = OnceLock::new();
    let link_re = MD_FILE_LINK_RE.get_or_init(|| {
        Regex::new(r"\[([^\]]+)\]\(file:///[^)]+\)").unwrap()
    });
    let div_re = TABLE_DIV_RE.get_or_init(|| {
        Regex::new(r"^\|?[\s:\-|]+\|?$").unwrap()
    });

    let unlinked = link_re.replace_all(input, "$1");
    let mut lines: Vec<String> = Vec::new();
    for raw in unlinked.lines() {
        let t = raw.trim();
        if t.is_empty() {
            if lines.last().map(|s| !s.is_empty()).unwrap_or(false) {
                lines.push(String::new());
            }
            continue;
        }
        if t == "---" || t == "***" || (t.contains('|') && div_re.is_match(t)) {
            continue;
        }
        lines.push(t.to_string());
    }
    while lines.last().map(|s| s.is_empty()).unwrap_or(false) {
        lines.pop();
    }
    let joined = lines.join("\n");
    let count = joined.chars().count();
    if count <= max_chars {
        joined
    } else {
        let head: String = joined.chars().take(max_chars).collect();
        format!("{head}…")
    }
}

/// Filter out zero-signal noise entries (bare timeout errors or tiny "I will check..." stubs).
fn is_low_signal_entry(status: &str, summary: &str, files: &[String]) -> bool {
    let trimmed = summary.trim();
    if trimmed.is_empty() {
        return true;
    }
    if status == "failed" && files.is_empty() {
        let low = trimmed.to_lowercase();
        if trimmed.len() <= 80
            && (trimmed.contains("专精执行超时")
                || trimmed.contains("已取消")
                || low.contains("timeout")
                || low.contains("cancelled"))
        {
            return true;
        }
    }
    if status == "completed" && files.is_empty() && trimmed.chars().count() < 48 {
        if trimmed.starts_with("我将先")
            || trimmed.starts_with("我先")
            || trimmed.starts_with("让我先")
            || trimmed.starts_with("好的，我将")
            || trimmed.starts_with("好的，我先")
        {
            return true;
        }
    }
    false
}

/// Conservatively extract explicit changed/mentioned file paths from specialist output.
pub fn extract_mentioned_files(text: &str) -> Vec<String> {
    static FILE_LINE_RE: OnceLock<Regex> = OnceLock::new();
    static PATH_RE: OnceLock<Regex> = OnceLock::new();
    let line_re = FILE_LINE_RE.get_or_init(|| {
        Regex::new(r"(?i)(变更文件|修改文件|改动文件|涉及文件|新增文件|files?\s*(changed|modified|updated)?)\s*[:：]").unwrap()
    });
    let path_re = PATH_RE.get_or_init(|| {
        Regex::new(r"([A-Za-z0-9_.\-]+(?:[\\/][A-Za-z0-9_.\-]+)+\.[A-Za-z0-9]{1,10})").unwrap()
    });

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in text.lines() {
        if !line_re.is_match(line) {
            continue;
        }
        for cap in path_re.captures_iter(line) {
            let p = cap[1].replace('\\', "/");
            if p.starts_with("http") || p.contains("..") {
                continue;
            }
            if seen.insert(p.to_lowercase()) {
                out.push(p);
                if out.len() >= SHARED_ENTRY_MAX_FILES {
                    return out;
                }
            }
        }
    }
    out
}

/// Extract optional Hub goal/topic from sessionPrefs title or session binding title.
pub fn resolve_hub_topic(store: &Value, parent_session_id: &str) -> String {
    if parent_session_id.is_empty() {
        return String::new();
    }
    let pref = store
        .get("sessionPrefs")
        .and_then(|m| m.get(parent_session_id))
        .and_then(|p| p.get("title"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if !pref.is_empty() && pref != "未命名对话" && pref != "新对话" {
        return trim_chars(pref, 120);
    }
    let bound = store
        .get("sessions")
        .and_then(|m| m.get(parent_session_id))
        .and_then(|s| s.get("title"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if !bound.is_empty() && bound != "未命名对话" && bound != "新对话" {
        return trim_chars(bound, 120);
    }
    String::new()
}

/// Build chronologically ordered completed/failed delegation entries for a Hub session.
pub fn build_shared_context_entries(
    store: &Value,
    parent_session_id: &str,
    exclude_run_id: &str,
) -> Vec<SharedContextEntry> {
    if parent_session_id.is_empty() {
        return Vec::new();
    }
    let Some(delegations) = store.get("delegations").and_then(|v| v.as_object()) else {
        return Vec::new();
    };

    let mut rows: Vec<(String, SharedContextEntry)> = Vec::new();
    for (key, d) in delegations {
        let p_id = d.get("parentSessionId").and_then(|v| v.as_str()).unwrap_or("");
        if p_id != parent_session_id {
            continue;
        }
        let run_id = d
            .get("runId")
            .or_else(|| d.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or(key.as_str())
            .to_string();
        if !exclude_run_id.is_empty() && run_id == exclude_run_id {
            continue;
        }
        let status = d.get("status").and_then(|v| v.as_str()).unwrap_or("");
        if status != "completed" && status != "failed" {
            continue;
        }
        let summary_raw = if status == "completed" {
            d.get("summary").and_then(|v| v.as_str()).unwrap_or("")
        } else {
            d.get("summary")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .or_else(|| d.get("error").and_then(|v| v.as_str()))
                .or_else(|| d.get("progressText").and_then(|v| v.as_str()))
                .unwrap_or("")
        };
        let summary = clean_summary_for_shared_board(summary_raw, SHARED_ENTRY_SUMMARY_MAX_CHARS);
        let mut files: Vec<String> = d
            .get("files")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str())
                    .map(|s| s.trim().replace('\\', "/"))
                    .filter(|s| !s.is_empty())
                    .take(SHARED_ENTRY_MAX_FILES)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if files.is_empty() && status == "completed" {
            files = extract_mentioned_files(summary_raw);
        }
        if is_low_signal_entry(status, &summary, &files) {
            continue;
        }
        let completed_at = d
            .get("completedAt")
            .or_else(|| d.get("startedAt"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let entry = SharedContextEntry {
            run_id,
            agent_id: d.get("agentId").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            agent_name: d
                .get("agentName")
                .and_then(|v| v.as_str())
                .unwrap_or("专精")
                .to_string(),
            capability: d
                .get("capability")
                .and_then(|v| v.as_str())
                .unwrap_or("readonly")
                .to_string(),
            cwd: d.get("cwd").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            status: status.to_string(),
            brief: trim_chars(
                d.get("brief").and_then(|v| v.as_str()).unwrap_or(""),
                SHARED_ENTRY_BRIEF_MAX_CHARS,
            ),
            summary,
            files,
            completed_at: completed_at.clone(),
        };
        rows.push((completed_at, entry));
    }

    // Sort oldest -> newest, keep the most recent SHARED_BOARD_MAX_ENTRIES entries
    rows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.run_id.cmp(&b.1.run_id)));
    if rows.len() > SHARED_BOARD_MAX_ENTRIES {
        rows.drain(0..(rows.len() - SHARED_BOARD_MAX_ENTRIES));
    }
    rows.into_iter().map(|(_, e)| e).collect()
}

/// Format the compact shared board block injected into a specialist prompt.
/// Returns `current_task_brief` unchanged when there are no prior entries and no topic.
pub fn format_shared_context_prompt(
    hub_topic: &str,
    entries: &[SharedContextEntry],
    current_task_brief: &str,
) -> String {
    if entries.is_empty() {
        return current_task_brief.to_string();
    }

    let header = [
        "<shared_context_board>",
        "以下为当前主会话下已完成的专精协作结论（按时间顺序自动同步，供你复用背景、避免重复调研或盲改；若需某条完整过程请查阅对应专精会话）：",
    ]
    .join("\n");

    let topic_line = if hub_topic.trim().is_empty() {
        String::new()
    } else {
        format!("\n主需求主题：{}", hub_topic.trim())
    };

    // Pack most recent entries first within SHARED_BOARD_MAX_CHARS budget, then restore chronological order.
    let footer = "\n</shared_context_board>\n\n<current_task>\n";
    let end_tag = "\n</current_task>";
    let budget = SHARED_BOARD_MAX_CHARS
        .saturating_sub(header.chars().count())
        .saturating_sub(topic_line.chars().count())
        .saturating_sub(32);

    let mut chosen: Vec<String> = Vec::new();
    let mut used = 0usize;
    for (idx, e) in entries.iter().enumerate().rev() {
        let cap_label = if e.capability == "write" { "编码" } else { "只读" };
        let st_label = if e.status == "completed" { "已完成" } else { "失败" };
        let mut block = format!(
            "\n{}. [{}·{}] {} · 任务：{}\n   结论：{}",
            idx + 1,
            cap_label,
            st_label,
            e.agent_name,
            e.brief,
            e.summary
        );
        if !e.files.is_empty() {
            block.push_str(&format!("\n   文件：{}", e.files.join(", ")));
        }
        let cost = block.chars().count();
        if used + cost > budget && !chosen.is_empty() {
            break;
        }
        used += cost;
        chosen.push(block);
    }
    chosen.reverse();

    format!(
        "{header}{topic_line}{}\n{footer}{current_task_brief}{end_tag}",
        chosen.join("")
    )
}

/// Serialize the shared board state for GET /api/shared-context.
pub fn build_shared_context_json(store: &Value, parent_session_id: &str) -> Value {
    let topic = resolve_hub_topic(store, parent_session_id);
    let entries = build_shared_context_entries(store, parent_session_id, "");
    let formatted = if entries.is_empty() {
        String::new()
    } else {
        format_shared_context_prompt(&topic, &entries, "")
    };
    let json_entries: Vec<Value> = entries
        .iter()
        .map(|e| {
            json!({
                "runId": e.run_id,
                "agentId": e.agent_id,
                "agentName": e.agent_name,
                "capability": e.capability,
                "cwd": e.cwd,
                "status": e.status,
                "brief": e.brief,
                "summary": e.summary,
                "files": e.files,
                "completedAt": e.completed_at,
            })
        })
        .collect();
    json!({
        "parentSessionId": parent_session_id,
        "topic": topic,
        "count": json_entries.len(),
        "entries": json_entries,
        "charCount": formatted.chars().count(),
        "budgetChars": SHARED_BOARD_MAX_CHARS,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_context_empty_leaves_brief_untouched() {
        let out = format_shared_context_prompt("某需求", &[], "直接执行任务");
        assert_eq!(out, "直接执行任务");
    }

    #[test]
    fn shared_context_extracts_files_conservatively() {
        let text = "已完成改造。\n变更文件：src/web/workbench.mjs, rust/crates/epoch-orch/src/lib.rs\n参考 https://example.com/a/b.js 不应提取";
        let files = extract_mentioned_files(text);
        assert_eq!(files, vec!["src/web/workbench.mjs", "rust/crates/epoch-orch/src/lib.rs"]);
    }

    #[test]
    fn shared_context_builds_chronological_and_respects_budget() {
        let store = json!({
            "sessionPrefs": { "agy:local:hub1": { "title": "会员分组多门店支持" } },
            "delegations": {
                "d1": {
                    "id": "d1",
                    "parentSessionId": "agy:local:hub1",
                    "agentId": "arch",
                    "agentName": "架构调研专精",
                    "capability": "readonly",
                    "cwd": "D:/repo",
                    "brief": "排查查询接口",
                    "summary": "定位到 src/member/query.rs 需要新增 store_ids 过滤。",
                    "status": "completed",
                    "completedAt": "2026-12-24T01:00:00Z"
                },
                "d2": {
                    "id": "d2",
                    "parentSessionId": "agy:local:hub1",
                    "agentId": "coder",
                    "agentName": "重型编码专精",
                    "capability": "write",
                    "cwd": "D:/repo",
                    "brief": "实现过滤参数",
                    "summary": "已完成改造。\n变更文件：src/member/query.rs",
                    "status": "completed",
                    "completedAt": "2026-12-24T01:05:00Z"
                },
                "d3": {
                    "id": "d3",
                    "parentSessionId": "agy:local:hub1",
                    "agentId": "reviewer",
                    "agentName": "审查专精",
                    "status": "running",
                    "brief": "当前运行中的不应出现"
                },
                "d4": {
                    "id": "d4",
                    "parentSessionId": "agy:local:other",
                    "agentId": "other",
                    "agentName": "别的主会话",
                    "status": "completed",
                    "summary": "不应泄露"
                }
            }
        });

        let entries = build_shared_context_entries(&store, "agy:local:hub1", "d3");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].agent_name, "架构调研专精");
        assert_eq!(entries[1].files, vec!["src/member/query.rs"]);

        let prompt = format_shared_context_prompt(
            &resolve_hub_topic(&store, "agy:local:hub1"),
            &entries,
            "请进行代码审查",
        );
        assert!(prompt.contains("<shared_context_board>"));
        assert!(prompt.contains("主需求主题：会员分组多门店支持"));
        assert!(prompt.contains("架构调研专精"));
        assert!(prompt.contains("src/member/query.rs"));
        assert!(!prompt.contains("不应泄露"));
        assert!(prompt.contains("<current_task>\n请进行代码审查\n</current_task>"));

        let api = build_shared_context_json(&store, "agy:local:hub1");
        assert_eq!(api["count"], 2);
        assert_eq!(api["topic"], "会员分组多门店支持");
    }

    #[test]
    fn shared_context_caps_long_history_keeping_newest() {
        let mut dels = serde_json::Map::new();
        for i in 1..=12 {
            dels.insert(
                format!("d{i:02}"),
                json!({
                    "id": format!("d{i:02}"),
                    "parentSessionId": "agy:local:hub",
                    "agentName": format!("专精{i}"),
                    "capability": "readonly",
                    "brief": format!("任务{i}"),
                    "summary": "中".repeat(450),
                    "status": "completed",
                    "completedAt": format!("2026-12-24T01:{i:02}:00Z")
                }),
            );
        }
        let store = json!({ "delegations": dels });
        let entries = build_shared_context_entries(&store, "agy:local:hub", "");
        assert_eq!(entries.len(), SHARED_BOARD_MAX_ENTRIES);
        assert_eq!(entries[0].run_id, "d05");
        assert_eq!(entries[7].run_id, "d12");

        let prompt = format_shared_context_prompt("压测主题", &entries, "收尾");
        assert!(prompt.contains("专精12"));
        assert!(prompt.chars().count() <= SHARED_BOARD_MAX_CHARS + 120);
    }

    #[test]
    fn shared_context_filters_noise_and_compacts_file_links() {
        let store = json!({
            "delegations": {
                "noise_timeout": {
                    "id": "noise_timeout",
                    "parentSessionId": "agy:local:h",
                    "agentName": "架构专精",
                    "status": "failed",
                    "error": "专精执行超时（>240s）",
                    "completedAt": "2026-12-24T01:01:00Z"
                },
                "noise_stub": {
                    "id": "noise_stub",
                    "parentSessionId": "agy:local:h",
                    "agentName": "调研专精",
                    "status": "completed",
                    "summary": "我将先查看工作区结构，并定位相关实现。",
                    "completedAt": "2026-12-24T01:02:00Z"
                },
                "good": {
                    "id": "good",
                    "parentSessionId": "agy:local:h",
                    "agentName": "调研专精",
                    "status": "completed",
                    "brief": "核查控制器",
                    "summary": "参考 [Controller.java](file:///D:/repo/a/b/c/Controller.java)\n|---|---| \n关键方法：applyRefund",
                    "completedAt": "2026-12-24T01:03:00Z"
                }
            }
        });
        let entries = build_shared_context_entries(&store, "agy:local:h", "");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].run_id, "good");
        assert!(!entries[0].summary.contains("[Controller.java]") && entries[0].summary.contains("Controller.java"));
        assert!(!entries[0].summary.contains("file:///"));
        assert!(!entries[0].summary.contains("|---|"));
        assert!(entries[0].summary.contains('\n'));
    }
}
