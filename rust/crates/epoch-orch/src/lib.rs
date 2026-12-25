pub mod assembly;
pub mod presets;
pub mod shared_context;

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use regex::Regex;
use tokio::sync::Mutex;

pub const HUB_SUMMARY_MAX_CHARS: usize = 3500;
pub const MAX_DELEGATION_DEPTH: usize = 2;

/// Truncate specialist output for Hub context budget without splitting UTF-8 codepoints.
pub fn truncate_for_hub_summary(text: &str, max_chars: usize) -> String {
    let cap = if max_chars == 0 {
        HUB_SUMMARY_MAX_CHARS
    } else {
        max_chars
    };
    let count = text.chars().count();
    if count <= cap {
        return text.to_string();
    }
    let head: String = text.chars().take(cap).collect();
    format!(
        "{head}\n\n…（摘要已按中枢预算截断，原始共 {count} 字符；完整过程请查看专精对话）"
    )
}

/// P1 2-tier depth guard & cycle prevention.
pub fn check_delegation_guard(
    depth: usize,
    caller_agent_id: Option<&str>,
    target_agent_id: &str,
) -> Result<(), String> {
    if depth > MAX_DELEGATION_DEPTH {
        return Err(format!(
            "编排深度拦截：已达最大委派层级（{MAX_DELEGATION_DEPTH}），禁止继续套娃委派"
        ));
    }
    if let Some(caller) = caller_agent_id {
        if !caller.is_empty() && caller == target_agent_id {
            return Err(format!("循环委派拦截：专精「{target_agent_id}」不可委派给自己"));
        }
    }
    Ok(())
}

/// Normalize workspace path for same-repo write mutex & anti-snowball dedup keys.
pub fn normalize_lock_cwd(cwd: &str) -> String {
    cwd.trim()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

/// Same-workspace async write mutex pool (write tasks serialize per repo; readonly tasks run concurrently).
#[derive(Clone, Default)]
pub struct WorkspaceWriteLocks {
    locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
}

impl WorkspaceWriteLocks {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn lock_for(&self, cwd: &str) -> Arc<Mutex<()>> {
        let key = normalize_lock_cwd(cwd);
        let mut map = self.locks.lock().await;
        map.entry(key)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }
}

/// Anti-snowball active run tracker: `(parentSessionId, agentId, normalizedCwd) -> runId`.
#[derive(Clone, Default)]
pub struct ActiveRunRegistry {
    active: Arc<Mutex<HashMap<(String, String, String), String>>>,
}

impl ActiveRunRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns `Ok(())` if registered cleanly, or `Err(existing_run_id)` if already running.
    pub async fn try_register(
        &self,
        parent_session_id: &str,
        agent_id: &str,
        cwd: &str,
        run_id: &str,
    ) -> Result<(), String> {
        let key = (
            parent_session_id.to_string(),
            agent_id.to_string(),
            normalize_lock_cwd(cwd),
        );
        let mut guard = self.active.lock().await;
        if let Some(existing) = guard.get(&key) {
            return Err(existing.clone());
        }
        guard.insert(key, run_id.to_string());
        Ok(())
    }

    pub async fn release(&self, parent_session_id: &str, agent_id: &str, cwd: &str, run_id: &str) {
        let key = (
            parent_session_id.to_string(),
            agent_id.to_string(),
            normalize_lock_cwd(cwd),
        );
        let mut guard = self.active.lock().await;
        if guard.get(&key).map(|s| s.as_str()) == Some(run_id) {
            guard.remove(&key);
        }
    }

    pub async fn active_run_ids(&self) -> Vec<String> {
        let guard = self.active.lock().await;
        guard.values().cloned().collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdaptiveTimeoutDecision {
    pub initial_sec: u64,
    pub hard_cap_sec: u64,
    pub idle_sec: u64,
    pub source: &'static str,
}

/// Compute an adaptive delegation timeout from explicit AI hint, configured base,
/// engine/capability, reasoning effort, and task complexity signals in `brief`.
pub fn compute_adaptive_delegation_timeout(
    explicit_ai_sec: Option<u64>,
    configured_base_sec: u64,
    engine: &str,
    capability: &str,
    reasoning_effort: &str,
    brief: &str,
) -> AdaptiveTimeoutDecision {
    let eng = engine.trim().to_lowercase();
    let cap = capability.trim().to_lowercase();
    let eff = reasoning_effort.trim().to_lowercase();

    if let Some(ai_sec) = explicit_ai_sec.filter(|&n| n > 0) {
        let initial_sec = ai_sec.clamp(60, 3600);
        let hard_cap_sec = initial_sec.saturating_add(480).clamp(initial_sec, 3600);
        let idle_sec = if eng == "agy" { 360 } else { 300 }.min(initial_sec).max(120);
        return AdaptiveTimeoutDecision {
            initial_sec,
            hard_cap_sec,
            idle_sec,
            source: "ai",
        };
    }

    let base = configured_base_sec.max(120);
    let low_brief = brief.to_lowercase();
    let heavy_build_or_refactor = [
        "重构", "落地", "实现", "新增", "改造", "编译", "单测", "测试", "maven", "mvn", "cargo",
        "pnpm", "npm", "gradle", "pytest", "跨模块", "跨仓", "全景", "完整方案", "接口",
    ]
    .iter()
    .any(|kw| low_brief.contains(kw))
        || brief.chars().count() >= 450;
    let broad_research = [
        "全景", "全面分析", "跨模块", "跨仓", "多仓", "调用链", "所有", "排查", "梳理",
    ]
    .iter()
    .any(|kw| low_brief.contains(kw))
        || brief.chars().count() >= 300;

    let floor = if cap == "write" {
        match (eng.as_str(), heavy_build_or_refactor) {
            ("codex", true) => 780,
            ("codex", false) => 600,
            (_, true) => 660,
            (_, false) => 480,
        }
    } else if broad_research {
        match eng.as_str() {
            "agy" => 480,
            "codex" => 480,
            _ => 420,
        }
    } else {
        base
    };

    let effort_mult: f64 = match eff.as_str() {
        "xhigh" => 1.5,
        "high" => 1.25,
        "low" => 0.85,
        _ => 1.0,
    };
    let raw = (base.max(floor) as f64) * effort_mult;
    let rounded = ((raw / 30.0).round() as u64).saturating_mul(30);
    let initial_sec = rounded.clamp(120, 2400);
    let hard_cap_sec = initial_sec.saturating_mul(2).clamp(initial_sec, 3600);
    let idle_sec = if eng == "agy" { 360 } else { 300 }.min(initial_sec).max(120);
    AdaptiveTimeoutDecision {
        initial_sec,
        hard_cap_sec,
        idle_sec,
        source: "auto",
    }
}

/// Strict read-only shell segment validator for readonly Antigravity specialists.
pub fn is_readonly_shell_segment(seg: &str) -> bool {
    static DANGEROUS_RE: OnceLock<Regex> = OnceLock::new();
    static ALLOWED_RE: OnceLock<Regex> = OnceLock::new();
    static GIT_RO_RE: OnceLock<Regex> = OnceLock::new();

    let s = seg.trim();
    if s.is_empty() {
        return true;
    }
    if s.contains('>') || s.contains("Remove-Item") || s.contains("Set-Content") || s.contains("Out-File") {
        return false;
    }
    let dangerous = DANGEROUS_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:rm|del|erase|rmdir|rd|mv|move|cp|copy|mkdir|md|touch|new-item|add-content|clear-content|clear-item|copy-item|move-item|remove-item|set-item|set-content|out-file|tee-object|invoke-expression|iex|ren|rename-item|npm\s+install|pnpm\s+add|git\s+(?:commit|push|reset|checkout|clean|rebase|merge|cherry-pick))\b").unwrap()
    });
    if dangerous.is_match(s) {
        return false;
    }
    if s.to_lowercase().starts_with("git ") {
        let git_ro = GIT_RO_RE.get_or_init(|| {
            Regex::new(r"(?i)^git\s+(?:-C\s+\S+\s+)?(?:status|diff|log|show|branch|rev-parse|ls-files|blame|grep)\b").unwrap()
        });
        return git_ro.is_match(s);
    }
    let allowed = ALLOWED_RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:ls|dir|gci|get-childitem|cat|type|gc|get-content|select-string|select-object|where-object|foreach-object|measure-object|sort-object|format-table|rg|grep|findstr|head|tail|wc|pwd|get-location|set-location|cd|test-path|stat|tree|node\s+-v|rustc\s+--version|cargo\s+--version)\b").unwrap()
    });
    allowed.is_match(s)
}

fn split_shell_segments_quote_aware(input: &str) -> Option<Vec<String>> {
    let mut segs = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for ch in input.chars() {
        if escaped {
            cur.push(ch);
            escaped = false;
            continue;
        }
        if let Some(q) = quote {
            if q == '"' && ch == '\\' {
                cur.push(ch);
                escaped = true;
                continue;
            }
            cur.push(ch);
            if ch == q {
                quote = None;
            }
            continue;
        }
        match ch {
            '"' | '\'' => {
                quote = Some(ch);
                cur.push(ch);
            }
            ';' | '|' | '\n' => {
                let t = cur.trim();
                if !t.is_empty() {
                    segs.push(t.to_string());
                }
                cur.clear();
            }
            _ => cur.push(ch),
        }
    }
    if quote.is_some() {
        return None;
    }
    let t = cur.trim();
    if !t.is_empty() {
        segs.push(t.to_string());
    }
    Some(segs)
}

pub fn is_safe_readonly_agy_approval(tool_name: &str, command_or_title: &str) -> bool {
    let t = tool_name.trim().to_lowercase();
    if matches!(
        t.as_str(),
        "read_file"
            | "view_file"
            | "view_file_outline"
            | "view_code_item"
            | "list_dir"
            | "find_by_name"
            | "grep_search"
            | "glob"
            | "read"
            | "search"
            | "fetch"
            | "list"
            | "view"
            | "think"
    ) {
        return true;
    }
    if matches!(
        t.as_str(),
        "run_command" | "execute" | "shell" | "terminal" | "bash" | "powershell"
    ) {
        let Some(segs) = split_shell_segments_quote_aware(command_or_title) else {
            return false;
        };
        return !segs.is_empty() && segs.iter().all(|seg| is_readonly_shell_segment(seg));
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn anti_snowball_write_mutex_and_readonly_whitelist_work() {
        let reg = ActiveRunRegistry::new();
        assert!(reg.try_register("hub1", "coder", "D:/Repo/", "run-1").await.is_ok());
        assert_eq!(
            reg.try_register("hub1", "coder", "d:\\repo", "run-2").await,
            Err("run-1".into())
        );
        reg.release("hub1", "coder", "D:\\Repo", "run-1").await;
        assert!(reg.try_register("hub1", "coder", "D:\\Repo", "run-2").await.is_ok());

        assert!(check_delegation_guard(2, Some("hub"), "coder").is_ok());
        assert!(check_delegation_guard(3, Some("hub"), "coder").is_err());
        assert!(check_delegation_guard(1, Some("coder"), "coder").is_err());

        assert!(is_safe_readonly_agy_approval("read_file", ""));
        assert!(is_safe_readonly_agy_approval("run_command", "git status; git diff"));
        assert!(!is_safe_readonly_agy_approval("run_command", "git reset --hard HEAD"));
        assert!(is_safe_readonly_agy_approval(
            "run_command",
            r#"Get-ChildItem -Path "D:\workspace\demo_service" -Recurse -File -Include "*.java" | Where-Object { $_.FullName -notmatch "\\target\\" } | Select-String -Pattern "refundOrder|partialRefundOrder" | ForEach-Object { "$($_.Path):$($_.LineNumber): $($_.Line.Trim())" }"#
        ));
        assert!(!is_safe_readonly_agy_approval(
            "run_command",
            r#"Get-ChildItem -Path "D:\repo" | ForEach-Object { Remove-Item $_.FullName }"#
        ));
        assert!(!is_safe_readonly_agy_approval("run_command", "echo hi > out.txt"));

        let long = "测".repeat(4000);
        let cut = truncate_for_hub_summary(&long, 3500);
        assert!(cut.contains("已按中枢预算截断"));

        let ai = compute_adaptive_delegation_timeout(Some(900), 240, "codex", "write", "medium", "实现");
        assert_eq!(ai.source, "ai");
        assert_eq!(ai.initial_sec, 900);
        assert_eq!(ai.hard_cap_sec, 1380);

        let codex_heavy = compute_adaptive_delegation_timeout(
            None,
            360,
            "codex",
            "write",
            "medium",
            "在 demo_service 中落地退款申请与审核并运行 Maven 编译和单测",
        );
        assert_eq!(codex_heavy.source, "auto");
        assert!(codex_heavy.initial_sec >= 780);
        assert!(codex_heavy.hard_cap_sec >= 1560);

        let agy_xhigh = compute_adaptive_delegation_timeout(
            None,
            240,
            "agy",
            "readonly",
            "xhigh",
            "全面分析跨模块退款业务全景",
        );
        assert_eq!(agy_xhigh.initial_sec, 720);
    }
}
