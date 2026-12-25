use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

fn user_request_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?is)<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>").unwrap())
}

fn injected_rule_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?is)^(?:\[DEV_EPOCH_RULES\][\s\S]*?\[/DEV_EPOCH_RULES\]\s*)+").unwrap()
    })
}

fn injected_agent_rule_prefix_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:@\[[^\]\r\n]*[\\/]\.agents[\\/]rules[\\/]dev-epoch-[^\]\r\n]*\.md(?:\s*\(editor contents\))?\]\s*)+").unwrap()
    })
}

fn injected_dev_epoch_marker_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?is)^Content of dev-epoch://[^\r\n]+:\s*[\s\S]*?<!--\s*/dev-epoch-context\s*-->\s*").unwrap()
    })
}

fn injected_legacy_active_rules_before_orch_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?is)^Content of dev-epoch://active-rules\.md:[\s\S]*Content of dev-epoch://orchestrator-hub-guide\.md:").unwrap()
    })
}

fn injected_legacy_orch_guide_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?is)^Content of dev-epoch://orchestrator-hub-guide\.md:\s*# AI 编排器中枢模式[\s\S]*?(?:## 已连接调度路由\r?\n(?:[ \t]*-\s+\*\*[^\r\n]+\r?\n(?:[ \t]{2,}-\s+[^\r\n]+\r?\n)*)+|（提示：当前编排器画布尚未连接[^\r\n]+\r?\n|\d+\.\s+\*\*自动验证与自愈闭环\*\*[^\r\n]+\r?\n|\d+\.\s+\*\*长任务分段等待与并行隔离\*\*[^\r\n]+\r?\n)\s*").unwrap()
    })
}

fn uploaded_image_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?im)(?:\(\s*|^\s*-\s+)([A-Za-z]:[^\r\n)\]]+\.(?:png|jpe?g|webp|gif)|/[^\r\n)\]]+\.(?:png|jpe?g|webp|gif))(?:\s*\)\s*\]|\s*$)")
            .unwrap()
    })
}

fn extract_uploaded_image_attachments(content: &str) -> Vec<Value> {
    let mut out = Vec::new();
    for cap in uploaded_image_re().captures_iter(content) {
        let Some(m) = cap.get(1) else {
            continue;
        };
        let raw_path = m.as_str().trim();
        let path = Path::new(raw_path);
        let Ok(meta) = fs::metadata(path) else {
            continue;
        };
        if !meta.is_file() || meta.len() > 4 * 1024 * 1024 {
            continue;
        }
        let Ok(bytes) = fs::read(path) else {
            continue;
        };
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("png")
            .to_ascii_lowercase();
        let mime = match ext.as_str() {
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            _ => "image/png",
        };
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("image.png")
            .to_string();
        let data_url = format!("data:{mime};base64,{}", B64.encode(&bytes));
        out.push(serde_json::json!({
            "kind": "image",
            "name": name,
            "mimeType": mime,
            "dataUrl": data_url
        }));
        if out.len() >= 4 {
            break;
        }
    }
    out
}

fn strip_user_wrapper(content: &str) -> String {
    let mut s = match user_request_re().captures(content) {
        Some(cap) => cap.get(1).map(|m| m.as_str()).unwrap_or(content),
        None => content,
    }
    .trim()
    .to_string();
    for _ in 0..6 {
        let next = injected_agent_rule_prefix_re().replace(&s, "");
        let next = injected_rule_re().replace(&next, "");
        let next = injected_dev_epoch_marker_re().replace(&next, "");
        let next = if next.contains("Content of dev-epoch://orchestrator-hub-guide.md:") && next.starts_with("Content of dev-epoch://active-rules.md:") {
            injected_legacy_active_rules_before_orch_re()
                .replace(&next, "Content of dev-epoch://orchestrator-hub-guide.md:")
                .into_owned()
        } else {
            next.into_owned()
        };
        let next = injected_legacy_orch_guide_re().replace(&next, "").trim().to_string();
        if next == s {
            break;
        }
        s = next;
    }
    s
}

fn normalize_args(raw: Option<&Value>) -> Value {
    let Some(val) = raw else {
        return Value::Null;
    };
    let Some(obj) = val.as_object() else {
        return val.clone();
    };
    let mut out = Map::new();
    for (k, v) in obj {
        if let Some(s) = v.as_str() {
            let t = s.trim();
            if (t.starts_with('"') && t.ends_with('"'))
                || (t.starts_with('{') && t.ends_with('}'))
                || (t.starts_with('[') && t.ends_with(']'))
            {
                if let Ok(parsed) = serde_json::from_str::<Value>(t) {
                    out.insert(k.clone(), parsed);
                    continue;
                }
            }
        }
        out.insert(k.clone(), v.clone());
    }
    Value::Object(out)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTurn {
    pub id: String,
    pub status: String,
    pub started_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptToolCall {
    pub call_id: String,
    pub name: String,
    pub title: String,
    pub status: String,
    pub input: Value,
    pub output: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TranscriptActivity {
    Thought { text: String },
    Tool {
        #[serde(rename = "callId")]
        call_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptMessage {
    pub seq: usize,
    pub item_id: String,
    pub turn_id: String,
    pub turn_status: String,
    pub role: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<TranscriptToolCall>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activities: Option<Vec<TranscriptActivity>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<Value>>,
    pub time: Option<String>,
    pub can_fork: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedTranscript {
    pub messages: Vec<TranscriptMessage>,
    pub turns: Vec<TranscriptTurn>,
}

/// High-speed Rust port of `parseTranscriptLines` in `src/providers/transcript-reader.mjs`.
pub fn parse_transcript_lines(raw: &str) -> ParsedTranscript {
    let mut messages: Vec<TranscriptMessage> = Vec::new();
    let mut turns: Vec<TranscriptTurn> = Vec::new();
    // Maps call_id -> (message_index, tool_call_index)
    let mut tool_index: HashMap<String, (usize, usize)> = HashMap::new();
    let mut current_turn_idx: Option<usize> = None;
    let mut current_assistant_idx: Option<usize> = None;
    let mut seq = 0usize;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let step_num = obj
            .get("step_index")
            .and_then(|v| v.as_u64())
            .map(|n| n as usize)
            .unwrap_or(turns.len());
        let step_id = format!("step-{step_num}");
        let entry_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let created_at = obj
            .get("created_at")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        if entry_type == "USER_INPUT"
            && obj.get("source").and_then(|v| v.as_str()) == Some("USER_EXPLICIT")
        {
            let content = obj.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let text = strip_user_wrapper(content);
            let attachments = extract_uploaded_image_attachments(content);
            if text.is_empty() && attachments.is_empty() {
                continue;
            }
            turns.push(TranscriptTurn {
                id: step_id.clone(),
                status: "completed".into(),
                started_at: created_at.clone(),
            });
            current_turn_idx = Some(turns.len() - 1);
            current_assistant_idx = None;
            seq += 1;
            messages.push(TranscriptMessage {
                seq,
                item_id: step_id.clone(),
                turn_id: step_id,
                turn_status: "completed".into(),
                role: "user".into(),
                text,
                thinking: None,
                tool_calls: None,
                activities: None,
                attachments: if attachments.is_empty() { None } else { Some(attachments) },
                time: created_at,
                can_fork: true,
            });
        } else if entry_type == "PLANNER_RESPONSE" {
            if current_turn_idx.is_none() {
                turns.push(TranscriptTurn {
                    id: step_id.clone(),
                    status: "completed".into(),
                    started_at: created_at.clone(),
                });
                current_turn_idx = Some(turns.len() - 1);
            }
            let turn_idx = current_turn_idx.unwrap();
            if let Some(status) = obj.get("status").and_then(|v| v.as_str()) {
                if status != "DONE" {
                    turns[turn_idx].status = if status == "ERROR" {
                        "failed".into()
                    } else {
                        "inProgress".into()
                    };
                }
            }
            let text = obj
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let thinking = obj
                .get("thinking")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let tool_calls: Vec<TranscriptToolCall> = obj
                .get("tool_calls")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .enumerate()
                        .map(|(i, tc)| {
                            let call_id = tc
                                .get("id")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string())
                                .unwrap_or_else(|| format!("{step_id}-tc-{i}"));
                            let name = tc
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("tool")
                                .to_string();
                            let raw_args = tc
                                .get("args")
                                .or_else(|| tc.get("arguments"))
                                .or_else(|| tc.get("input"))
                                .or_else(|| tc.get("parameters"));
                            TranscriptToolCall {
                                call_id,
                                title: name.clone(),
                                name,
                                status: "completed".into(),
                                input: normalize_args(raw_args),
                                output: String::new(),
                            }
                        })
                        .collect()
                })
                .unwrap_or_default();

            if text.is_empty() && thinking.is_empty() && tool_calls.is_empty() {
                continue;
            }

            let turn_id = turns[turn_idx].id.clone();
            let turn_status = turns[turn_idx].status.clone();
            let need_new = match current_assistant_idx {
                Some(idx) => messages[idx].turn_id != turn_id,
                None => true,
            };
            if need_new {
                seq += 1;
                messages.push(TranscriptMessage {
                    seq,
                    item_id: step_id,
                    turn_id,
                    turn_status: turn_status.clone(),
                    role: "assistant".into(),
                    text: String::new(),
                    thinking: Some(String::new()),
                    tool_calls: Some(Vec::new()),
                    activities: Some(Vec::new()),
                    attachments: None,
                    time: created_at.clone(),
                    can_fork: turn_status == "completed",
                });
                current_assistant_idx = Some(messages.len() - 1);
            }

            let msg_idx = current_assistant_idx.unwrap();
            let msg = &mut messages[msg_idx];

            if !thinking.is_empty() {
                let th = msg.thinking.get_or_insert_with(String::new);
                if !th.is_empty() {
                    th.push_str("\n\n");
                }
                th.push_str(&thinking);
                msg.activities
                    .get_or_insert_with(Vec::new)
                    .push(TranscriptActivity::Thought { text: thinking });
            }
            for tc in tool_calls {
                let cid = tc.call_id.clone();
                let list = msg.tool_calls.get_or_insert_with(Vec::new);
                let tc_idx = list.len();
                list.push(tc);
                tool_index.insert(cid.clone(), (msg_idx, tc_idx));
                msg.activities
                    .get_or_insert_with(Vec::new)
                    .push(TranscriptActivity::Tool { call_id: cid });
            }
            if !text.is_empty() {
                if !msg.text.is_empty() {
                    msg.text.push_str("\n\n");
                }
                msg.text.push_str(&text);
            }
            if created_at.is_some() {
                msg.time = created_at;
            }
        } else if let Some(cid) = obj
            .get("tool_call_id")
            .or_else(|| obj.get("call_id"))
            .and_then(|v| v.as_str())
        {
            if let Some(&(msg_idx, tc_idx)) = tool_index.get(cid) {
                if let Some(list) = messages[msg_idx].tool_calls.as_mut() {
                    if let Some(target) = list.get_mut(tc_idx) {
                        let out = obj
                            .get("output")
                            .or_else(|| obj.get("content"))
                            .or_else(|| obj.get("result"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        if !out.is_empty() {
                            target.output = out.chars().take(2000).collect();
                        }
                        let is_err = obj.get("status").and_then(|v| v.as_str()) == Some("ERROR")
                            || obj.get("is_error").and_then(|v| v.as_bool()) == Some(true);
                        if is_err {
                            target.status = "failed".into();
                        }
                    }
                }
            }
        }
    }

    let turn_status_map: HashMap<&str, &str> = turns
        .iter()
        .map(|t| (t.id.as_str(), t.status.as_str()))
        .collect();

    for msg in &mut messages {
        if msg.role == "assistant" {
            if msg.thinking.as_deref().unwrap_or("").is_empty() {
                msg.thinking = None;
            }
            if msg.tool_calls.as_ref().map(|v| v.is_empty()).unwrap_or(true) {
                msg.tool_calls = None;
            }
            if msg.activities.as_ref().map(|v| v.is_empty()).unwrap_or(true) {
                msg.activities = None;
            }
        }
        if let Some(&st) = turn_status_map.get(msg.turn_id.as_str()) {
            msg.turn_status = st.to_string();
            msg.can_fork = matches!(st, "completed" | "interrupted" | "failed");
        }
    }

    ParsedTranscript { messages, turns }
}

pub fn transcript_paths(native_id: &str, brain_root: &Path) -> (PathBuf, PathBuf) {
    let base = brain_root
        .join(native_id)
        .join(".system_generated")
        .join("logs");
    (base.join("transcript.jsonl"), base.join("transcript_full.jsonl"))
}

pub fn default_brain_root() -> PathBuf {
    let app_data_dir =
        std::env::var("DEV_EPOCH_AGY_APP_DATA_DIR").unwrap_or_else(|_| "antigravity-cli".into());
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".gemini")
        .join(app_data_dir)
        .join("brain")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedSessionRef {
    pub provider: String,
    pub host_id: String,
    pub native_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedTranscriptSession {
    pub id: String,
    #[serde(rename = "ref")]
    pub session_ref: ScannedSessionRef,
    pub cwd: String,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub persisted: bool,
    pub state: String,
    pub checked_at: i64,
    pub native_fork_from: Option<String>,
    pub cached: bool,
}

fn extract_quick_title(raw_head: &str) -> String {
    for line in raw_head.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if entry.get("type").and_then(|v| v.as_str()) == Some("USER_INPUT")
            && entry.get("source").and_then(|v| v.as_str()) == Some("USER_EXPLICIT")
        {
            let content = entry.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let cleaned: String = strip_user_wrapper(content)
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            if !cleaned.is_empty() {
                return cleaned.chars().take(80).collect();
            }
        }
    }
    String::new()
}

pub fn scan_local_transcript_sessions(brain_root: Option<&Path>) -> Vec<ScannedTranscriptSession> {
    let root = brain_root
        .map(PathBuf::from)
        .unwrap_or_else(default_brain_root);
    let Ok(rd) = fs::read_dir(&root) else {
        return Vec::new();
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let mut rows = Vec::new();
    for ent in rd.flatten() {
        if !ent.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let native_id = ent.file_name().to_string_lossy().to_string();
        if native_id.starts_with('.') {
            continue;
        }
        let (compact, full) = transcript_paths(&native_id, &root);
        let file_path = if compact.exists() {
            compact
        } else if full.exists() {
            full
        } else {
            continue;
        };
        let Ok(meta) = fs::metadata(&file_path) else {
            continue;
        };
        let updated_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(now);
        let created_at = meta
            .created()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(updated_at);

        let mut head = String::new();
        if let Ok(mut f) = File::open(&file_path) {
            let mut buf = vec![0u8; 32768];
            if let Ok(n) = f.read(&mut buf) {
                head = String::from_utf8_lossy(&buf[..n]).to_string();
            }
        }
        let title = {
            let t = extract_quick_title(&head);
            if t.is_empty() {
                "未命名对话".into()
            } else {
                t
            }
        };

        rows.push(ScannedTranscriptSession {
            id: format!("agy:local:{native_id}"),
            session_ref: ScannedSessionRef {
                provider: "agy".into(),
                host_id: "local".into(),
                native_id,
            },
            cwd: String::new(),
            title,
            created_at,
            updated_at,
            persisted: true,
            state: "idle".into(),
            checked_at: now,
            native_fork_from: None,
            cached: true,
        });
    }
    rows.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_multi_step_tool_batches_into_one_assistant_turn() {
        let raw = r#"{"step_index":0,"type":"USER_INPUT","source":"USER_EXPLICIT","content":"<USER_REQUEST>\n分析性能\n</USER_REQUEST>","created_at":"2026-12-23T01:00:00Z"}
{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","thinking":"先看目录","tool_calls":[{"id":"tc1","name":"run_command","args":{"cmd":"ls"}}]}
{"step_index":2,"tool_call_id":"tc1","output":"src/ Cargo.toml"}
{"step_index":3,"type":"PLANNER_RESPONSE","status":"DONE","content":"已完成分析。"}
"#;
        let parsed = parse_transcript_lines(raw);
        assert_eq!(parsed.turns.len(), 1);
        assert_eq!(parsed.messages.len(), 2);
        assert_eq!(parsed.messages[0].role, "user");
        assert_eq!(parsed.messages[0].text, "分析性能");
        assert_eq!(parsed.messages[1].role, "assistant");
        assert_eq!(parsed.messages[1].text, "已完成分析。");
        assert_eq!(parsed.messages[1].thinking.as_deref(), Some("先看目录"));
        let calls = parsed.messages[1].tool_calls.as_ref().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].output, "src/ Cargo.toml");
    }

    #[test]
    fn strips_legacy_and_marked_dev_epoch_injected_resources() {
        let legacy = "Content of dev-epoch://orchestrator-hub-guide.md:\n# AI 编排器中枢模式 · 标准研发\n1. **严格分工**\n4. **自动验证与自愈闭环**\n\n## 已连接调度路由\n- **资料调研** → `agent-1` **调研**\n- **代码实现** → `agent-2` **编码**\n- **独立审查** → `agent-3` **审查**\n当前需要增加退款的申请和审核";
        assert_eq!(strip_user_wrapper(legacy), "当前需要增加退款的申请和审核");

        let marked = "Content of dev-epoch://orchestrator-hub-guide.md:\n# AI 编排器中枢模式\n任意内容\n<!-- /dev-epoch-context -->\n请分析日志";
        assert_eq!(strip_user_wrapper(marked), "请分析日志");

        let marked_rules = "Content of dev-epoch://active-rules.md:\n# 项目生效规则\n- 规则 1\n<!-- /dev-epoch-context -->\nContent of dev-epoch://orchestrator-hub-guide.md:\n# AI 编排器中枢模式\n<!-- /dev-epoch-context -->\n真正的用户问题";
        assert_eq!(strip_user_wrapper(marked_rules), "真正的用户问题");
    }
}
