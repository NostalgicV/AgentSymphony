use std::fs;
use std::path::Path;

use serde_json::{json, Value};

pub const MERGE_PAGE_CHARS: usize = 10_000;

/// Paginate UTF-8 text into `MERGE_PAGE_CHARS`-char chunks matching `contextPages()` in JS.
pub fn context_pages(text: &str) -> Vec<String> {
    let mut pages = Vec::new();
    let mut cur = String::new();
    let mut count = 0usize;
    for ch in text.chars() {
        cur.push(ch);
        count += 1;
        if count >= MERGE_PAGE_CHARS {
            pages.push(std::mem::take(&mut cur));
            count = 0;
        }
    }
    if !cur.is_empty() {
        pages.push(cur);
    }
    pages
}

fn validate_merge_id(id: &str) -> Result<&str, String> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 100
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("合并记录标识无效".into());
    }
    Ok(trimmed)
}

/// Native Rust reader for `GET /api/merge_context` and `epoch_read` MCP tool.
pub fn read_merge_context(
    data_dir: &Path,
    store: &Value,
    id: &str,
    source_id: Option<&str>,
    cursor: Option<&str>,
) -> Result<Value, String> {
    let mid = validate_merge_id(id)?;
    let merge = store
        .get("merges")
        .and_then(|m| m.get(mid))
        .ok_or_else(|| format!("找不到合并或软分叉记录：{mid}"))?;

    let sources = merge
        .get("sources")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let Some(sid) = source_id.filter(|s| !s.trim().is_empty()) else {
        return Ok(json!({
            "id": mid,
            "mode": merge.get("mode").cloned().unwrap_or_else(|| json!("merge")),
            "strategy": merge.get("strategy").cloned().unwrap_or_else(|| json!("distilled")),
            "project": merge.get("project").cloned().unwrap_or_else(|| json!("")),
            "createdAt": merge.get("createdAt").cloned().unwrap_or(Value::Null),
            "sources": sources,
        }));
    };

    let src_idx = sources
        .iter()
        .position(|s| s.get("sessionId").and_then(|v| v.as_str()) == Some(sid))
        .ok_or_else(|| format!("合并记录中不包含来源：{sid}"))?;
    let src = &sources[src_idx];

    let snapshot_file = src
        .get("snapshotPath")
        .and_then(|v| v.as_str())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            data_dir
                .join("merges")
                .join(mid)
                .join(format!("source-{}.txt", src_idx + 1))
        });

    let raw = fs::read_to_string(&snapshot_file)
        .map_err(|_| format!("来源快照文件不存在或无法读取：{}", snapshot_file.display()))?;
    let pages = context_pages(&raw);
    let page_idx: usize = cursor
        .unwrap_or("0")
        .trim()
        .parse::<usize>()
        .map_err(|_| "分页游标 cursor 无效".to_string())?;

    if page_idx >= pages.len() && !pages.is_empty() {
        return Err("分页游标超出范围".into());
    }
    let text = pages.get(page_idx).cloned().unwrap_or_default();
    let next_cursor = if page_idx + 1 < pages.len() {
        Value::String((page_idx + 1).to_string())
    } else {
        Value::Null
    };

    Ok(json!({
        "id": mid,
        "sourceId": sid,
        "title": src.get("title").cloned().unwrap_or_else(|| json!("")),
        "throughTurnId": src.get("throughTurnId").cloned().unwrap_or(Value::Null),
        "page": page_idx,
        "pageCount": pages.len(),
        "nextCursor": next_cursor,
        "text": text,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn paginates_and_reads_merge_context_snapshots() {
        let dir = tempdir().unwrap();
        let merge_dir = dir.path().join("merges").join("m-001");
        fs::create_dir_all(&merge_dir).unwrap();
        let snap_path = merge_dir.join("source-1.txt");
        let content = "A".repeat(12_500);
        fs::write(&snap_path, &content).unwrap();

        let store = json!({
            "merges": {
                "m-001": {
                    "id": "m-001",
                    "mode": "merge",
                    "strategy": "distilled",
                    "project": "D:\\Repo",
                    "sources": [{
                        "sessionId": "agy:local:s1",
                        "title": "Chat 1",
                        "throughTurnId": "t3",
                        "snapshotPath": snap_path.to_string_lossy().to_string()
                    }]
                }
            }
        });

        let manifest = read_merge_context(dir.path(), &store, "m-001", None, None).unwrap();
        assert_eq!(manifest["sources"].as_array().unwrap().len(), 1);

        let p0 = read_merge_context(dir.path(), &store, "m-001", Some("agy:local:s1"), Some("0")).unwrap();
        assert_eq!(p0["pageCount"], 2);
        assert_eq!(p0["nextCursor"], "1");
        assert_eq!(p0["text"].as_str().unwrap().len(), 10_000);

        let p1 = read_merge_context(dir.path(), &store, "m-001", Some("agy:local:s1"), Some("1")).unwrap();
        assert!(p1["nextCursor"].is_null());
        assert_eq!(p1["text"].as_str().unwrap().len(), 2_500);
    }
}
