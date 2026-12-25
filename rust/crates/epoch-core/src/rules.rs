use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const RULE_FILE_MAX_BYTES: usize = 24_000;
pub const RULES_BUDGET_TOKENS: usize = 20_000;
pub const MANAGED_PREFIX: &str = "dev-epoch-";
const EXCLUDE_START: &str = "# dev-epoch-workbench managed local rules";
const EXCLUDE_END: &str = "# end dev-epoch-workbench";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RulePreset {
    pub preset_key: String,
    pub title: String,
    pub kind: String,
    pub trigger: String,
    pub glob: String,
    pub description: String,
    pub slash_command: String,
    pub tags: Vec<String>,
    pub global: bool,
    pub content: String,
}

pub fn builtin_presets() -> Vec<RulePreset> {
    vec![
        RulePreset {
            preset_key: "zh-engineering-core".into(),
            title: "简洁中文工程规范".into(),
            kind: "rule".into(),
            trigger: "always".into(),
            glob: String::new(),
            description: "默认以简洁中文沟通，先定位根因再修改，改动后必须跑通构建与测试".into(),
            slash_command: String::new(),
            tags: vec!["通用".into(), "规范".into()],
            global: false,
            content: [
                "# 工程协作核心规范",
                "",
                "- **沟通语言**：默认使用简洁、准确的简体中文回复；代码标识符与路径保留原样。",
                "- **先看后改**：修改代码前先阅读相关文件与调用链，不要凭猜测改动接口或删除逻辑。",
                "- **最小改动**：只改动与当前任务直接相关的代码，保持既有风格与架构一致性。",
                "- **必做验证**：完成代码修改后，运行项目对应的构建与测试命令并确认通过，再汇报结论。",
            ]
            .join("\n"),
        },
        RulePreset {
            preset_key: "safety-boundaries".into(),
            title: "安全与变更边界红线".into(),
            kind: "rule".into(),
            trigger: "always".into(),
            glob: String::new(),
            description: "防止误删数据、泄露凭据或引入未经确认的重型依赖".into(),
            slash_command: String::new(),
            tags: vec!["安全".into(), "规范".into()],
            global: false,
            content: [
                "# 安全与变更边界",
                "",
                "- 严禁将 API Key、Token、密码或私有证书硬编码到源码与日志中。",
                "- 禁止在未经确认的情况下执行破坏性 Git/数据库操作（如 `reset --hard`、`DROP TABLE`）或修改项目目录之外的用户数据。",
                "- 新增第三方运行时依赖包之前，先说明选型理由并征得用户确认。",
            ]
            .join("\n"),
        },
        RulePreset {
            preset_key: "test-quality-glob".into(),
            title: "自动化测试编写准则".into(),
            kind: "rule".into(),
            trigger: "glob".into(),
            glob: "test/**, **/*.test.*, **/*.spec.*".into(),
            description: "编写或修改测试文件时自动加载：保证隔离、确定性与边界覆盖".into(),
            slash_command: String::new(),
            tags: vec!["测试".into()],
            global: false,
            content: [
                "# 自动化测试准则",
                "",
                "- 每个用例使用独立临时目录或内存状态，结束后在 `finally` 中清理，避免污染本机状态或相互影响。",
                "- 同时覆盖正常路径与关键异常/边界条件（空输入、非法路径、重复提交、并发竞争）。",
                "- 避免使用无条件固定 `sleep` 等待异步结果，优先使用事件监听或带超时的条件轮询。",
            ]
            .join("\n"),
        },
        RulePreset {
            preset_key: "prompt-code-review".into(),
            title: "代码审查清单".into(),
            kind: "prompt".into(),
            trigger: "always".into(),
            glob: String::new(),
            description: "对当前改动或指定模块做结构化 Code Review，按严重度分级输出".into(),
            slash_command: "review".into(),
            tags: vec!["评审".into(), "质量".into()],
            global: false,
            content: [
                "请对 {{目标范围：当前未提交改动 / 指定文件}} 进行一次严谨的代码审查，按以下维度排查并按「P0 阻断 / P1 隐患 / P2 建议」分级输出：",
                "1. **正确性与边界条件**：空值、异常分支、竞态或状态不一致。",
                "2. **安全与权限**：注入、路径穿越、越权或敏感信息泄露。",
                "3. **性能与资源释放**：冗余 I/O、内存/句柄泄漏、无效重渲染。",
                "4. **可维护性**：职责边界、命名清晰度与测试覆盖缺口。",
                "",
                "每条问题请给出具体文件路径与最小修改建议。",
            ]
            .join("\n"),
        },
        RulePreset {
            preset_key: "prompt-root-cause".into(),
            title: "根因排查 SOP".into(),
            kind: "prompt".into(),
            trigger: "always".into(),
            glob: String::new(),
            description: "遇到疑难 Bug 时按假设-验证-修复三步定位根因，避免盲改".into(),
            slash_command: "rootcause".into(),
            tags: vec!["排障".into(), "SOP".into()],
            global: false,
            content: [
                "请针对以下问题执行根因排查（先诊断，暂不直接大改代码）：",
                "- **现象 / 报错**：{{粘贴现象或错误日志}}",
                "- **预期行为**：{{期望结果}}",
                "",
                "请先：",
                "1. 阅读相关代码路径，列出最可能的 2–3 个根因假设及证据；",
                "2. 说明如何用最小成本验证每个假设；",
                "3. 确认根因后再给出最小、可回归验证的修复方案。",
            ]
            .join("\n"),
        },
    ]
}

pub fn estimate_rule_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let mut cjk = 0usize;
    let mut other = 0usize;
    for ch in text.chars() {
        let code = ch as u32;
        if (0x2e80..=0x9fff).contains(&code) {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    ((cjk as f64) * 0.9 + (other as f64) / 3.6).ceil() as usize
}

pub fn slugify_rule(title: &str, fallback_id: &str) -> String {
    let mut ascii = String::new();
    let mut prev_dash = true;
    for ch in title.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            ascii.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            ascii.push('-');
            prev_dash = true;
        }
    }
    let ascii = ascii.trim_matches('-');
    let ascii: String = ascii.chars().take(32).collect();

    let clean_id: String = fallback_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_lowercase();
    let short_id = if clean_id.len() > 6 {
        clean_id[clean_id.len() - 6..].to_string()
    } else if clean_id.is_empty() {
        "rule".to_string()
    } else {
        clean_id
    };
    if ascii.is_empty() {
        short_id
    } else {
        format!("{ascii}-{short_id}")
    }
}

fn norm_win_cmp(p: &str) -> String {
    p.replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

pub fn normalize_project_path_key(store: &Value, project_path: &str) -> String {
    if project_path.is_empty() {
        return String::new();
    }
    let target = norm_win_cmp(project_path);
    for bucket in ["projects", "projectRules"] {
        if let Some(map) = store.get(bucket).and_then(|v| v.as_object()) {
            for key in map.keys() {
                if norm_win_cmp(key) == target {
                    return key.clone();
                }
            }
        }
    }
    project_path.to_string()
}

fn now_iso() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    // Lightweight RFC3339-like UTC timestamp without extra crate
    let secs = (ms / 1000) as i64;
    let sub_ms = ms % 1000;
    let days = secs.div_euclid(86400);
    let sec_of_day = secs.rem_euclid(86400);
    let hour = sec_of_day / 3600;
    let min = (sec_of_day % 3600) / 60;
    let sec = sec_of_day % 60;
    // Civil from days (Howard Hinnant algorithm)
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{sub_ms:03}Z")
}

fn random_hex4() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id() as u128;
    let mix = nanos ^ (pid << 16) ^ (nanos >> 17);
    format!("{:08x}", (mix & 0xffff_ffff) as u32)
}

pub fn normalize_rule_input(input: &Value, existing: Option<&Value>) -> Result<Value, String> {
    let get_str = |k: &str| -> String {
        input
            .get(k)
            .and_then(|v| v.as_str())
            .or_else(|| existing.and_then(|e| e.get(k)).and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string()
    };

    let title = get_str("title").trim().to_string();
    if title.is_empty() || title.chars().count() > 120 {
        return Err("标题须为 1–120 个字符".into());
    }
    let kind = match input.get("kind").and_then(|v| v.as_str()) {
        Some("prompt") => "prompt",
        Some("rule") => "rule",
        _ => existing
            .and_then(|e| e.get("kind"))
            .and_then(|v| v.as_str())
            .unwrap_or("rule"),
    };
    let trigger = match input.get("trigger").and_then(|v| v.as_str()) {
        Some(t @ ("always" | "glob" | "auto")) => t,
        _ => existing
            .and_then(|e| e.get("trigger"))
            .and_then(|v| v.as_str())
            .unwrap_or("always"),
    };
    let glob = if kind == "rule" && trigger == "glob" {
        get_str("glob").trim().chars().take(300).collect::<String>()
    } else {
        String::new()
    };
    let description: String = get_str("description").trim().chars().take(300).collect();

    let raw_slash = get_str("slashCommand")
        .trim()
        .trim_start_matches('/')
        .to_lowercase();
    let slash_command: String = if kind == "prompt" {
        raw_slash
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .take(32)
            .collect()
    } else {
        String::new()
    };

    let content = get_str("content").replace("\r\n", "\n");
    if content.trim().is_empty() {
        return Err("规则或提示词正文不能为空".into());
    }
    if kind == "rule" && content.len() > RULE_FILE_MAX_BYTES {
        return Err(format!(
            "单条规则正文超出 Antigravity 上限（最大 {RULE_FILE_MAX_BYTES} 字节，当前 {} 字节）",
            content.len()
        ));
    }
    if content.len() > 64_000 {
        return Err("正文不能超过 64KB".into());
    }

    let tags: Vec<String> = if let Some(arr) = input.get("tags").and_then(|v| v.as_array()) {
        let mut seen = HashSet::new();
        arr.iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty() && seen.insert(s.clone()))
            .take(12)
            .collect()
    } else if let Some(arr) = existing
        .and_then(|e| e.get("tags"))
        .and_then(|v| v.as_array())
    {
        arr.iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect()
    } else {
        Vec::new()
    };

    let global = if kind == "rule" {
        input
            .get("global")
            .and_then(|v| v.as_bool())
            .or_else(|| existing.and_then(|e| e.get("global")).and_then(|v| v.as_bool()))
            .unwrap_or(false)
    } else {
        false
    };
    let pinned = input
        .get("pinned")
        .and_then(|v| v.as_bool())
        .or_else(|| existing.and_then(|e| e.get("pinned")).and_then(|v| v.as_bool()))
        .unwrap_or(false);

    let now = now_iso();
    let created_at = existing
        .and_then(|e| e.get("createdAt"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| now.clone());
    let id = existing
        .and_then(|e| e.get("id"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| {
            input
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.trim().to_string())
        })
        .unwrap_or_else(|| format!("rule-{}", random_hex4()));

    Ok(json!({
        "id": id,
        "title": title,
        "kind": kind,
        "trigger": trigger,
        "glob": glob,
        "description": description,
        "slashCommand": slash_command,
        "content": content,
        "tags": tags,
        "global": global,
        "pinned": pinned,
        "createdAt": created_at,
        "updatedAt": now,
    }))
}

pub fn resolve_project_active_rules(store: &Value, project_path: &str) -> Value {
    let empty_obj = serde_json::Map::new();
    let rules_map = store
        .get("rules")
        .and_then(|v| v.as_object())
        .unwrap_or(&empty_obj);
    let key = normalize_project_path_key(store, project_path);
    let cfg = if !key.is_empty() {
        store.get("projectRules").and_then(|v| v.get(&key))
    } else {
        None
    };

    let disabled_set: HashSet<String> = cfg
        .and_then(|c| c.get("disabledGlobalIds"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let explicit_ids: Vec<String> = cfg
        .and_then(|c| c.get("ruleIds"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let mut seen = HashSet::new();
    let mut active: Vec<Value> = Vec::new();

    for rule in rules_map.values() {
        if rule.get("kind").and_then(|v| v.as_str()) != Some("rule") {
            continue;
        }
        if rule.get("global").and_then(|v| v.as_bool()) != Some(true) {
            continue;
        }
        let Some(rid) = rule.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        if disabled_set.contains(rid) {
            continue;
        }
        seen.insert(rid.to_string());
        let mut r = rule.clone();
        if let Some(o) = r.as_object_mut() {
            o.insert("source".into(), json!("global"));
        }
        active.push(r);
    }

    for id in &explicit_ids {
        if seen.contains(id) {
            continue;
        }
        let Some(rule) = rules_map.get(id) else {
            continue;
        };
        if rule.get("kind").and_then(|v| v.as_str()) != Some("rule") {
            continue;
        }
        seen.insert(id.clone());
        let mut r = rule.clone();
        if let Some(o) = r.as_object_mut() {
            o.insert("source".into(), json!("project"));
        }
        active.push(r);
    }

    let mut total_bytes = 0usize;
    let mut total_tokens = 0usize;
    let mut always_tokens = 0usize;
    for r in &active {
        let content = r.get("content").and_then(|v| v.as_str()).unwrap_or("");
        total_bytes += content.len();
        let toks = estimate_rule_tokens(content);
        total_tokens += toks;
        if r.get("trigger").and_then(|v| v.as_str()) == Some("always") {
            always_tokens += toks;
        }
    }

    let sync_mode = match cfg.and_then(|c| c.get("syncMode")).and_then(|v| v.as_str()) {
        Some("shared") => "shared",
        _ => "local",
    };
    let last_synced_at = cfg
        .and_then(|c| c.get("lastSyncedAt"))
        .cloned()
        .unwrap_or(Value::Null);

    json!({
        "project": if !key.is_empty() { key } else { project_path.to_string() },
        "syncMode": sync_mode,
        "lastSyncedAt": last_synced_at,
        "rules": active,
        "budget": {
            "totalBytes": total_bytes,
            "totalTokens": total_tokens,
            "alwaysTokens": always_tokens,
            "maxTokens": RULES_BUDGET_TOKENS,
            "perFileMaxBytes": RULE_FILE_MAX_BYTES,
            "ratio": ((always_tokens as f64) / (RULES_BUDGET_TOKENS as f64)).min(1.0),
            "overBudget": always_tokens > RULES_BUDGET_TOKENS
        }
    })
}

fn escape_yaml(val: &str) -> String {
    val.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace(['\r', '\n'], " ")
        .trim()
        .to_string()
}

pub fn format_native_rule_file(rule: &Value, filename_slug: &str) -> String {
    let trigger = rule.get("trigger").and_then(|v| v.as_str()).unwrap_or("always");
    let native_trigger = match trigger {
        "glob" => "glob",
        "auto" => "model_decision",
        _ => "always_on",
    };
    let desc = escape_yaml(
        rule.get("description")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| rule.get("title").and_then(|v| v.as_str()))
            .unwrap_or(""),
    );
    let mut fm = vec![
        "---".to_string(),
        format!("name: {MANAGED_PREFIX}{filename_slug}"),
        format!("description: \"{desc}\""),
        format!("trigger: {native_trigger}"),
    ];
    if native_trigger == "glob" {
        let glob = rule.get("glob").and_then(|v| v.as_str()).unwrap_or("");
        if !glob.is_empty() {
            fm.push(format!("globs: \"{}\"", escape_yaml(glob)));
        }
    }
    let id = rule.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let content = rule
        .get("content")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    fm.push("---".into());
    fm.push(String::new());
    fm.push(format!("<!-- managed-by: dev-epoch-workbench rule-id:{id} -->"));
    fm.push(String::new());
    fm.push(content.into());
    fm.push(String::new());
    fm.join("\n")
}

fn find_git_dir(start_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let mut cur = start_dir.to_path_buf();
    for _ in 0..12 {
        let candidate = cur.join(".git");
        if let Ok(meta) = fs::metadata(&candidate) {
            if meta.is_dir() {
                return Some((candidate, cur));
            }
            if meta.is_file() {
                if let Ok(raw) = fs::read_to_string(&candidate) {
                    for line in raw.lines() {
                        if let Some(rest) = line.trim().strip_prefix("gitdir:") {
                            let resolved = cur.join(rest.trim());
                            if resolved.exists() {
                                return Some((resolved, cur));
                            }
                        }
                    }
                }
            }
        }
        let parent = cur.parent()?.to_path_buf();
        if parent == cur {
            break;
        }
        cur = parent;
    }
    None
}

fn exclude_block_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(&format!(
            r"\r?\n?{}[\s\S]*?{}\r?\n?",
            regex::escape(EXCLUDE_START),
            regex::escape(EXCLUDE_END)
        ))
        .unwrap()
    })
}

fn update_git_info_exclude(project_path: &Path, should_exclude: bool) -> Value {
    let Some((git_dir, repo_root)) = find_git_dir(project_path) else {
        return json!({ "gitExcluded": false, "hasGit": false });
    };
    let info_dir = git_dir.join("info");
    let exclude_file = info_dir.join("exclude");
    let existing = fs::read_to_string(&exclude_file).unwrap_or_default();
    let cleaned = exclude_block_re()
        .replace_all(&existing, "")
        .trim_end()
        .to_string();

    if !should_exclude {
        if cleaned != existing.trim_end() && exclude_file.exists() {
            let next = if cleaned.is_empty() {
                String::new()
            } else {
                format!("{cleaned}\n")
            };
            let _ = fs::write(&exclude_file, next);
        }
        return json!({ "gitExcluded": false, "hasGit": true });
    }

    let rel_from_repo = project_path
        .strip_prefix(&repo_root)
        .ok()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    let rel_trimmed = rel_from_repo.trim_matches('/');
    let pattern = if rel_trimmed.is_empty() {
        format!("/.agents/rules/{MANAGED_PREFIX}*.md")
    } else {
        format!("/{rel_trimmed}/.agents/rules/{MANAGED_PREFIX}*.md")
    };
    let block = format!("{EXCLUDE_START}\n{pattern}\n{EXCLUDE_END}");
    let next = if cleaned.is_empty() {
        format!("{block}\n")
    } else {
        format!("{cleaned}\n\n{block}\n")
    };
    let _ = fs::create_dir_all(&info_dir);
    let _ = fs::write(&exclude_file, next);
    json!({ "gitExcluded": true, "hasGit": true, "pattern": pattern })
}

pub fn sync_project_rules_to_workspace(project_path: &str, store: &Value) -> Value {
    let resolved = resolve_project_active_rules(store, project_path);
    let p = Path::new(project_path);
    if project_path.is_empty() || !p.exists() {
        let mut out = resolved.as_object().cloned().unwrap_or_default();
        out.insert("ok".into(), json!(false));
        out.insert("synced".into(), json!(false));
        out.insert(
            "reason".into(),
            json!("工作区目录不存在或暂不可访问，将在新建会话时通过上下文注入兜底"),
        );
        out.insert("writtenFiles".into(), json!([]));
        out.insert("removedFiles".into(), json!([]));
        return Value::Object(out);
    }

    let rules_dir = p.join(".agents").join("rules");
    let mut desired: BTreeMap<String, String> = BTreeMap::new();
    if let Some(arr) = resolved.get("rules").and_then(|v| v.as_array()) {
        for (idx, rule) in arr.iter().enumerate() {
            let title = rule.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let id = rule.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let slug = format!("{:02}-{}", idx + 1, slugify_rule(title, id));
            let filename = format!("{MANAGED_PREFIX}{slug}.md");
            desired.insert(filename, format_native_rule_file(rule, &slug));
        }
    }

    let mut written_files = Vec::new();
    let mut removed_files = Vec::new();

    let result: Result<(), std::io::Error> = (|| {
        if !desired.is_empty() {
            fs::create_dir_all(&rules_dir)?;
        }
        if rules_dir.exists() {
            for ent in fs::read_dir(&rules_dir)?.flatten() {
                let name = ent.file_name().to_string_lossy().to_string();
                if !name.starts_with(MANAGED_PREFIX) || !name.ends_with(".md") {
                    continue;
                }
                if !desired.contains_key(&name) {
                    fs::remove_file(ent.path())?;
                    removed_files.push(name);
                }
            }
        }
        for (filename, content) in &desired {
            let full_path = rules_dir.join(filename);
            let same = fs::read_to_string(&full_path)
                .map(|s| s == *content)
                .unwrap_or(false);
            if !same {
                fs::write(&full_path, content)?;
            }
            written_files.push(filename.clone());
        }
        Ok(())
    })();

    let mut out = resolved.as_object().cloned().unwrap_or_default();
    match result {
        Ok(()) => {
            let sync_mode = resolved
                .get("syncMode")
                .and_then(|v| v.as_str())
                .unwrap_or("local");
            let git_res = update_git_info_exclude(p, sync_mode == "local" && !desired.is_empty());
            if let Some(go) = git_res.as_object() {
                for (k, v) in go {
                    out.insert(k.clone(), v.clone());
                }
            }
            out.insert("ok".into(), json!(true));
            out.insert("synced".into(), json!(true));
            out.insert("rulesDir".into(), json!(rules_dir.to_string_lossy().to_string()));
            out.insert("writtenFiles".into(), json!(written_files));
            out.insert("removedFiles".into(), json!(removed_files));
        }
        Err(e) => {
            out.insert("ok".into(), json!(false));
            out.insert("synced".into(), json!(false));
            out.insert("reason".into(), json!(e.to_string()));
            out.insert("writtenFiles".into(), json!(written_files));
            out.insert("removedFiles".into(), json!(removed_files));
        }
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn syncs_rules_and_updates_git_info_exclude_without_pollution() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join(".git").join("info")).unwrap();
        let proj = dir.path().to_string_lossy().to_string();

        let rule = normalize_rule_input(
            &json!({
                "title": "Rust Core Style",
                "kind": "rule",
                "trigger": "always",
                "content": "# Always test",
                "global": true
            }),
            None,
        )
        .unwrap();
        let rid = rule["id"].as_str().unwrap().to_string();

        let store = json!({
            "rules": { rid: rule },
            "projectRules": {
                proj.clone(): { "ruleIds": [], "disabledGlobalIds": [], "syncMode": "local" }
            }
        });

        let synced = sync_project_rules_to_workspace(&proj, &store);
        assert_eq!(synced["ok"], true);
        assert_eq!(synced["synced"], true);
        assert_eq!(synced["gitExcluded"], true);
        assert_eq!(synced["writtenFiles"].as_array().unwrap().len(), 1);

        let exclude = fs::read_to_string(dir.path().join(".git/info/exclude")).unwrap();
        assert!(exclude.contains("/.agents/rules/dev-epoch-*.md"));
    }
}
