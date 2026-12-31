use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use crate::store::{SqliteStore, StoreError};

pub const AI_WB_OP_KIND: &str = "ai-workbench";
const MAX_AI_WB_OPS: usize = 120;

fn now_iso_utc() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let secs = (ms / 1000) as i64;
    let sub_ms = ms % 1000;
    let days = secs.div_euclid(86400);
    let sec_of_day = secs.rem_euclid(86400);
    let hour = sec_of_day / 3600;
    let min = (sec_of_day % 3600) / 60;
    let sec = sec_of_day % 60;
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

fn new_op_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id() as u128;
    format!("aiop-{:x}-{:04x}", (nanos / 1_000_000) as u64, ((nanos ^ pid) & 0xffff) as u16)
}

#[derive(Debug, Clone, Default)]
pub struct AuditSnapshot {
    /// Map-based buckets keyed by entry ID: `Some(val)` restores entry, `None` deletes entry.
    pub buckets: BTreeMap<String, BTreeMap<String, Option<Value>>>,
    /// Whole-bucket replacement (used for array buckets like `categories` or whole `workspaceCategories`).
    pub whole_buckets: BTreeMap<String, Option<Value>>,
}

impl AuditSnapshot {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn capture_entry(&mut self, store: &Value, bucket: &str, key: &str) {
        let val = store.get(bucket).and_then(|b| b.get(key)).cloned();
        self.buckets
            .entry(bucket.to_string())
            .or_default()
            .entry(key.to_string())
            .or_insert(val);
    }

    pub fn capture_whole_bucket(&mut self, store: &Value, bucket: &str) {
        let val = store.get(bucket).cloned();
        self.whole_buckets
            .entry(bucket.to_string())
            .or_insert(val);
    }

    pub fn to_value(&self) -> Value {
        let mut buckets_obj = Map::new();
        for (bucket, entries) in &self.buckets {
            let mut m = Map::new();
            for (k, opt_v) in entries {
                m.insert(
                    k.clone(),
                    match opt_v {
                        Some(v) => json!({ "exists": true, "value": v }),
                        None => json!({ "exists": false }),
                    },
                );
            }
            buckets_obj.insert(bucket.clone(), Value::Object(m));
        }

        let mut whole_obj = Map::new();
        for (bucket, opt_v) in &self.whole_buckets {
            whole_obj.insert(
                bucket.clone(),
                match opt_v {
                    Some(v) => json!({ "exists": true, "value": v }),
                    None => json!({ "exists": false }),
                },
            );
        }

        json!({
            "buckets": buckets_obj,
            "wholeBuckets": whole_obj
        })
    }

    pub fn is_empty(&self) -> bool {
        self.buckets.is_empty() && self.whole_buckets.is_empty()
    }
}

pub fn record_ai_operation_in_store(
    store: &mut Value,
    action: &str,
    summary: &str,
    caller_session_id: &str,
    scope: &str,
    before: &AuditSnapshot,
    affected_ids: Vec<String>,
    sync_projects: Vec<String>,
    undoable: bool,
) -> Value {
    if !store.get("operations").map(|v| v.is_object()).unwrap_or(false) {
        store["operations"] = json!({});
    }
    let id = new_op_id();
    let now = now_iso_utc();
    let record = json!({
        "id": id,
        "kind": AI_WB_OP_KIND,
        "stage": "complete",
        "actor": "ai-mcp",
        "action": action,
        "scope": scope,
        "summary": summary,
        "callerSessionId": caller_session_id,
        "affectedIds": affected_ids,
        "syncProjects": sync_projects,
        "undoable": undoable && !before.is_empty(),
        "undone": false,
        "createdAt": now,
        "before": before.to_value(),
    });
    store["operations"][&id] = record.clone();

    // Prune oldest AI audit entries beyond MAX_AI_WB_OPS without touching recovery records
    let mut ai_keys: Vec<(String, String)> = store["operations"]
        .as_object()
        .map(|m| {
            m.iter()
                .filter(|(_, v)| v.get("kind").and_then(|x| x.as_str()) == Some(AI_WB_OP_KIND))
                .map(|(k, v)| {
                    (
                        v.get("createdAt")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string(),
                        k.clone(),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    if ai_keys.len() > MAX_AI_WB_OPS {
        ai_keys.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        let drop_n = ai_keys.len() - MAX_AI_WB_OPS;
        if let Some(ops) = store["operations"].as_object_mut() {
            for (_, k) in ai_keys.into_iter().take(drop_n) {
                ops.remove(&k);
            }
        }
    }

    // Return compact summary without giant `before` payload for API responses
    compact_op_record(&record)
}

pub fn compact_op_record(rec: &Value) -> Value {
    json!({
        "id": rec.get("id").cloned().unwrap_or(Value::Null),
        "kind": rec.get("kind").cloned().unwrap_or(Value::Null),
        "action": rec.get("action").cloned().unwrap_or(Value::Null),
        "scope": rec.get("scope").cloned().unwrap_or(Value::Null),
        "summary": rec.get("summary").cloned().unwrap_or(Value::Null),
        "callerSessionId": rec.get("callerSessionId").cloned().unwrap_or(Value::Null),
        "affectedIds": rec.get("affectedIds").cloned().unwrap_or_else(|| json!([])),
        "syncProjects": rec.get("syncProjects").cloned().unwrap_or_else(|| json!([])),
        "undoable": rec.get("undoable").and_then(|v| v.as_bool()).unwrap_or(false),
        "undone": rec.get("undone").and_then(|v| v.as_bool()).unwrap_or(false),
        "createdAt": rec.get("createdAt").cloned().unwrap_or(Value::Null),
        "undoneAt": rec.get("undoneAt").cloned().unwrap_or(Value::Null),
    })
}

pub fn list_ai_operations(store: &Value, limit: usize) -> Vec<Value> {
    let cap = limit.clamp(1, 200);
    let mut rows: Vec<&Value> = store
        .get("operations")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.values()
                .filter(|v| v.get("kind").and_then(|x| x.as_str()) == Some(AI_WB_OP_KIND))
                .collect()
        })
        .unwrap_or_default();
    rows.sort_by(|a, b| {
        let bt = b.get("createdAt").and_then(|v| v.as_str()).unwrap_or("");
        let at = a.get("createdAt").and_then(|v| v.as_str()).unwrap_or("");
        bt.cmp(at)
    });
    rows.into_iter().take(cap).map(compact_op_record).collect()
}

pub fn undo_ai_operation(store: &SqliteStore, op_id: &str) -> Result<Value, StoreError> {
    let clean_id = op_id.trim();
    if clean_id.is_empty() {
        return Err(StoreError::InvalidFormat("缺少操作记录 opId".into()));
    }
    store.update_store(|st| {
        let op = st
            .get("operations")
            .and_then(|m| m.get(clean_id))
            .cloned()
            .ok_or_else(|| StoreError::InvalidFormat(format!("未找到操作记录：{clean_id}")))?;
        if op.get("kind").and_then(|v| v.as_str()) != Some(AI_WB_OP_KIND) {
            return Err(StoreError::InvalidFormat("该记录不是 AI 工作台操作，无法撤销".into()));
        }
        if op.get("undone").and_then(|v| v.as_bool()) == Some(true) {
            return Err(StoreError::InvalidFormat("该操作已经撤销过了".into()));
        }
        if op.get("undoable").and_then(|v| v.as_bool()) != Some(true) {
            return Err(StoreError::InvalidFormat("该操作不支持自动撤销".into()));
        }
        let Some(before) = op.get("before").and_then(|v| v.as_object()) else {
            return Err(StoreError::InvalidFormat("缺少回滚快照".into()));
        };

        let mut restored_buckets = Vec::new();
        if let Some(buckets) = before.get("buckets").and_then(|v| v.as_object()) {
            for (bucket, entries_val) in buckets {
                let Some(entries) = entries_val.as_object() else {
                    continue;
                };
                if !st.get(bucket).map(|v| v.is_object()).unwrap_or(false) {
                    st[bucket] = json!({});
                }
                if let Some(target_map) = st.get_mut(bucket).and_then(|v| v.as_object_mut()) {
                    for (k, snap) in entries {
                        let exists = snap.get("exists").and_then(|v| v.as_bool()).unwrap_or(false);
                        if exists {
                            if let Some(val) = snap.get("value") {
                                target_map.insert(k.clone(), val.clone());
                            }
                        } else {
                            target_map.remove(k);
                        }
                    }
                    restored_buckets.push(bucket.clone());
                }
            }
        }

        if let Some(whole) = before.get("wholeBuckets").and_then(|v| v.as_object()) {
            for (bucket, snap) in whole {
                let exists = snap.get("exists").and_then(|v| v.as_bool()).unwrap_or(false);
                if exists {
                    if let Some(val) = snap.get("value") {
                        st[bucket] = val.clone();
                    }
                } else if let Some(root) = st.as_object_mut() {
                    root.remove(bucket);
                }
                if !restored_buckets.contains(bucket) {
                    restored_buckets.push(bucket.clone());
                }
            }
        }

        let now = now_iso_utc();
        if let Some(op_mut) = st["operations"].get_mut(clean_id).and_then(|v| v.as_object_mut()) {
            op_mut.insert("undone".into(), json!(true));
            op_mut.insert("undoneAt".into(), json!(now));
        }

        let updated_op = st["operations"][clean_id].clone();
        Ok(json!({
            "ok": true,
            "operation": compact_op_record(&updated_op),
            "restoredBuckets": restored_buckets,
            "syncProjects": updated_op.get("syncProjects").cloned().unwrap_or_else(|| json!([])),
            "affectedIds": updated_op.get("affectedIds").cloned().unwrap_or_else(|| json!([])),
            "scope": updated_op.get("scope").cloned().unwrap_or_else(|| json!("sessions")),
        }))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn records_and_undoes_ai_operation_without_touching_recovery_ops() {
        let dir = tempdir().unwrap();
        let store = SqliteStore::open(dir.path()).unwrap();

        let op_id = store
            .update_store(|st| {
                st["operations"] = json!({
                    "legacy-1": { "id": "legacy-1", "kind": "create", "stage": "pending" }
                });
                st["sessionPrefs"] = json!({
                    "agy:h:1": { "title": "旧标题", "tags": ["old"] }
                });
                let mut before = AuditSnapshot::new();
                before.capture_entry(st, "sessionPrefs", "agy:h:1");
                before.capture_entry(st, "sessionPrefs", "agy:h:2");

                st["sessionPrefs"]["agy:h:1"] = json!({ "title": "新标题", "tags": ["new"] });
                st["sessionPrefs"]["agy:h:2"] = json!({ "tags": ["added"] });

                let rec = record_ai_operation_in_store(
                    st,
                    "update_session_meta",
                    "更新 2 条对话标签",
                    "agy:h:main",
                    "sessions",
                    &before,
                    vec!["agy:h:1".into(), "agy:h:2".into()],
                    vec![],
                    true,
                );
                Ok(rec["id"].as_str().unwrap().to_string())
            })
            .unwrap();

        let snap = store.read_snapshot().unwrap();
        assert_eq!(list_ai_operations(&snap, 20).len(), 1);
        assert_eq!(snap["operations"]["legacy-1"]["stage"], "pending");

        let undone = undo_ai_operation(&store, &op_id).unwrap();
        assert_eq!(undone["ok"], true);

        let after = store.read_snapshot().unwrap();
        assert_eq!(after["sessionPrefs"]["agy:h:1"]["title"], "旧标题");
        assert!(after["sessionPrefs"].get("agy:h:2").is_none());
        assert_eq!(after["operations"][&op_id]["undone"], true);
        assert!(undo_ai_operation(&store, &op_id).is_err());
    }
}
