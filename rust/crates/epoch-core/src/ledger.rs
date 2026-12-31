use std::collections::HashSet;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::store::{SqliteStore, StoreError};

const UNCATEGORIZED_ID: &str = "uncategorized";

pub fn default_categories() -> Value {
    json!([
        { "id": "incident", "name": "线上告警", "color": "#ef4444" },
        { "id": "feature", "name": "需求开发", "color": "#6366f1" },
        { "id": "refactor", "name": "优化重构", "color": "#0ea5e9" },
        { "id": "investigate", "name": "排障调研", "color": "#f59e0b" },
        { "id": "release", "name": "发版整理", "color": "#10b981" }
    ])
}

pub fn workspace_category_key(cwd: &str) -> String {
    let raw = cwd.trim();
    if raw.is_empty() {
        return String::new();
    }
    let mut norm = raw.replace('\\', "/").trim_end_matches('/').to_string();
    let b = norm.as_bytes();
    if b.len() == 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        norm.push('/');
    }
    norm.to_lowercase()
}

fn now_iso() -> String {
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

fn non_empty(v: Option<&Value>) -> String {
    v.and_then(|x| x.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string()
}

fn safe_key(k: &str) -> Result<String, StoreError> {
    let t = k.trim();
    if matches!(t, "__proto__" | "constructor" | "prototype") {
        return Err(StoreError::InvalidFormat("不允许的标识符".into()));
    }
    Ok(t.to_string())
}

fn string_list(v: Option<&Value>) -> Result<Vec<String>, StoreError> {
    let Some(arr) = v.and_then(|x| x.as_array()) else {
        return Ok(vec![]);
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        if let Some(s) = item.as_str() {
            let clean = safe_key(s)?;
            if !clean.is_empty() && seen.insert(clean.clone()) {
                out.push(clean);
            }
        }
    }
    Ok(out)
}

fn is_valid_hex_color(s: &str) -> bool {
    let Some(hex) = s.strip_prefix('#') else {
        return false;
    };
    (hex.len() == 3 || hex.len() == 6) && hex.chars().all(|c| c.is_ascii_hexdigit())
}

fn path_basename(p: &str) -> String {
    Path::new(p)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| p.to_string())
}

fn ensure_project<'a>(store: &'a mut Value, path: &str, display_name: &str) -> &'a mut Value {
    if !store.get("projects").map(|v| v.is_object()).unwrap_or(false) {
        store["projects"] = json!({});
    }
    let exists = store["projects"].get(path).is_some();
    if !exists {
        let name = if !display_name.is_empty() {
            display_name.to_string()
        } else {
            path_basename(path)
        };
        store["projects"][path] = json!({
            "path": path,
            "name": name,
            "versions": []
        });
    } else if !display_name.is_empty() {
        let cur_name = store["projects"][path]
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if cur_name.is_empty() {
            store["projects"][path]["name"] = json!(display_name);
        }
    }
    &mut store["projects"][path]
}

fn fnv1a_hex8(s: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{:08x}", (hash & 0xffff_ffff) as u32)
}

fn task_id_of(store: &Value, project: &str, version: &str, title: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = true;
    for ch in title.to_lowercase().chars() {
        let ok = ch.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fa5}').contains(&ch);
        if ok {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
    }
    let slug: String = slug.trim_matches('-').chars().take(40).collect();
    let slug_part = if slug.is_empty() { "task" } else { &slug };
    let base = format!(
        "{}-{}-{}-{}",
        path_basename(project),
        fnv1a_hex8(project),
        version,
        slug_part
    );
    let mut id = base.clone();
    let mut n = 2usize;
    while let Some(existing) = store.get("tasks").and_then(|t| t.get(&id)) {
        if existing.get("title").and_then(|v| v.as_str()) == Some(title) {
            break;
        }
        id = format!("{base}-{n}");
        n += 1;
    }
    id
}

fn compare_task_order(a: &Value, b: &Value) -> std::cmp::Ordering {
    let ao = a.get("boardOrder").and_then(|v| v.as_i64()).unwrap_or(i64::MAX);
    let bo = b.get("boardOrder").and_then(|v| v.as_i64()).unwrap_or(i64::MAX);
    ao.cmp(&bo).then_with(|| {
        let ac = a.get("createdAt").and_then(|v| v.as_str()).unwrap_or("");
        let bc = b.get("createdAt").and_then(|v| v.as_str()).unwrap_or("");
        ac.cmp(bc)
    })
}

pub fn handle_project(store: &SqliteStore, body: &Value) -> Result<Value, StoreError> {
    let project = non_empty(body.get("project"));
    if project.is_empty() {
        return Err(StoreError::InvalidFormat("必须给项目路径 project".into()));
    }
    let display_name = non_empty(body.get("name"));
    let initial_version = non_empty(body.get("initialVersion"));
    let initial_version_name = non_empty(body.get("initialVersionName"));

    store.update_store(|st| {
        let entry = ensure_project(st, &project, &display_name);
        if !display_name.is_empty() {
            entry["name"] = json!(display_name);
        }
        if !initial_version.is_empty() {
            let versions = entry["versions"].as_array_mut();
            if let Some(arr) = versions {
                let exists = arr
                    .iter()
                    .any(|item| item.get("id").and_then(|v| v.as_str()) == Some(initial_version.as_str()));
                if !exists {
                    arr.push(json!({
                        "id": initial_version,
                        "name": if initial_version_name.is_empty() { initial_version.clone() } else { initial_version_name },
                        "note": "",
                        "status": "active",
                        "createdAt": now_iso(),
                        "endedAt": Value::Null,
                    }));
                }
            }
        }
        Ok(json!({ "ok": true, "project": st["projects"][&project] }))
    })
}

pub fn handle_version(store: &SqliteStore, body: &Value) -> Result<Value, StoreError> {
    let project = non_empty(body.get("project"));
    let id = non_empty(body.get("id"));
    if project.is_empty() {
        return Err(StoreError::InvalidFormat("必须给项目路径 project".into()));
    }
    if id.is_empty() {
        return Err(StoreError::InvalidFormat("必须给迭代号 id".into()));
    }
    if let Some(status_val) = body.get("status") {
        if !matches!(status_val.as_str(), Some("done" | "active")) {
            return Err(StoreError::InvalidFormat("迭代状态无效".into()));
        }
    }

    store.update_store(|st| {
        let entry = ensure_project(st, &project, &non_empty(body.get("projectName")));
        if !entry.get("versions").map(|v| v.is_array()).unwrap_or(false) {
            entry["versions"] = json!([]);
        }
        let arr = entry["versions"].as_array_mut().unwrap();
        let req_status = body.get("status").and_then(|v| v.as_str());
        let name = non_empty(body.get("name"));
        let note_present = body.get("note").is_some();
        let note = non_empty(body.get("note"));

        if let Some(existing) = arr
            .iter_mut()
            .find(|item| item.get("id").and_then(|v| v.as_str()) == Some(id.as_str()))
        {
            let status = req_status
                .or_else(|| existing.get("status").and_then(|v| v.as_str()))
                .unwrap_or("active")
                .to_string();
            if !name.is_empty() {
                existing["name"] = json!(name);
            }
            if note_present {
                existing["note"] = json!(note);
            }
            existing["status"] = json!(status);
            if status == "done" && existing.get("endedAt").map(|v| v.is_null()).unwrap_or(true) {
                existing["endedAt"] = json!(now_iso());
            } else if status == "active" {
                existing["endedAt"] = Value::Null;
            }
        } else {
            let status = req_status.unwrap_or("active");
            arr.push(json!({
                "id": id,
                "name": if name.is_empty() { id.clone() } else { name },
                "note": note,
                "status": status,
                "createdAt": now_iso(),
                "endedAt": if status == "done" { json!(now_iso()) } else { Value::Null },
            }));
        }
        Ok(json!({ "ok": true, "project": st["projects"][&project] }))
    })
}

pub fn handle_task(store: &SqliteStore, body: &Value) -> Result<Value, StoreError> {
    let project = non_empty(body.get("project"));
    let version = non_empty(body.get("version"));
    let title = non_empty(body.get("title"));
    let id = non_empty(body.get("id"));
    if project.is_empty() {
        return Err(StoreError::InvalidFormat("必须给项目路径 project".into()));
    }
    if version.is_empty() {
        return Err(StoreError::InvalidFormat("必须给迭代号 version".into()));
    }
    if id.is_empty() && title.is_empty() {
        return Err(StoreError::InvalidFormat("新建任务必须给标题 title".into()));
    }
    let labels = if body.get("labels").is_some() {
        Some(string_list(body.get("labels"))?)
    } else {
        None
    };

    store.update_store(|st| {
        if !st.get("tasks").map(|v| v.is_object()).unwrap_or(false) {
            st["tasks"] = json!({});
        }
        let entry = ensure_project(st, &project, &non_empty(body.get("projectName")));
        let has_ver = entry
            .get("versions")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().any(|item| item.get("id").and_then(|x| x.as_str()) == Some(version.as_str())))
            .unwrap_or(false);
        if !has_ver {
            return Err(StoreError::InvalidFormat(format!(
                "项目里没有迭代 {version}（先在面板上新建）"
            )));
        }

        let status_ids: Vec<String> = st
            .get("statuses")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|s| s.get("id").and_then(|x| x.as_str()).map(String::from))
                    .collect()
            })
            .unwrap_or_default();

        let requested = body.get("status").and_then(|v| v.as_str()).map(String::from);
        if let Some(ref req) = requested {
            if !status_ids.contains(req) {
                return Err(StoreError::InvalidFormat(format!("没有这个任务状态：{req}")));
            }
        }

        let existing_id = if !id.is_empty() {
            if let Some(ex) = st["tasks"].get(&id) {
                if ex.get("project").and_then(|v| v.as_str()) != Some(project.as_str()) {
                    return Err(StoreError::InvalidFormat("不能修改其他项目的任务".into()));
                }
                Some(id.clone())
            } else {
                None
            }
        } else {
            st["tasks"].as_object().and_then(|map| {
                map.iter()
                    .find(|(_, t)| {
                        t.get("project").and_then(|v| v.as_str()) == Some(project.as_str())
                            && t.get("version").and_then(|v| v.as_str()) == Some(version.as_str())
                            && t.get("title").and_then(|v| v.as_str()) == Some(title.as_str())
                    })
                    .map(|(k, _)| k.clone())
            })
        };

        let status = requested.clone().unwrap_or_else(|| {
            existing_id
                .as_ref()
                .and_then(|eid| st["tasks"].get(eid))
                .and_then(|t| t.get("status"))
                .and_then(|v| v.as_str())
                .filter(|s| status_ids.iter().any(|x| x == s))
                .map(String::from)
                .unwrap_or_else(|| status_ids.first().cloned().unwrap_or_else(|| "open".into()))
        });

        let placing = body.as_object().map(|o| o.contains_key("beforeId")).unwrap_or(false);

        if existing_id.is_none() {
            if placing {
                return Err(StoreError::InvalidFormat(
                    "任务已不存在或不属于当前迭代，请刷新看板".into(),
                ));
            }
            if title.is_empty() {
                return Err(StoreError::InvalidFormat("新建任务必须给标题 title".into()));
            }
            let task_id = if !id.is_empty() {
                id.clone()
            } else {
                task_id_of(st, &project, &version, &title)
            };
            let now = now_iso();
            let task_val = json!({
                "id": task_id,
                "project": project,
                "version": version,
                "title": title,
                "status": status,
                "labels": labels.unwrap_or_default(),
                "note": non_empty(body.get("note")),
                "createdAt": now,
                "updatedAt": now,
            });
            st["tasks"][&task_id] = task_val.clone();
            return Ok(json!({ "ok": true, "task": task_val, "created": true }));
        }

        let eid = existing_id.unwrap();
        let ex_ver = st["tasks"][&eid]
            .get("version")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if ex_ver != version {
            return Err(StoreError::InvalidFormat(
                "任务不能换迭代（换迭代请新建一条）".into(),
            ));
        }

        let mut ordered_col_ids: Option<Vec<String>> = None;
        if placing {
            if requested.is_none() {
                return Err(StoreError::InvalidFormat(
                    "请指定目标状态和有效的排序位置".into(),
                ));
            }
            let before_val = body.get("beforeId").unwrap();
            if !before_val.is_null() && !before_val.is_string() {
                return Err(StoreError::InvalidFormat(
                    "请指定目标状态和有效的排序位置".into(),
                ));
            }
            let mut col: Vec<(String, Value)> = st["tasks"]
                .as_object()
                .map(|m| {
                    m.iter()
                        .filter(|(k, t)| {
                            *k != &eid
                                && t.get("project").and_then(|v| v.as_str()) == Some(project.as_str())
                                && t.get("version").and_then(|v| v.as_str()) == Some(version.as_str())
                                && t.get("status").and_then(|v| v.as_str()) == Some(status.as_str())
                        })
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect()
                })
                .unwrap_or_default();
            col.sort_by(|a, b| compare_task_order(&a.1, &b.1));
            let mut ids: Vec<String> = col.into_iter().map(|(k, _)| k).collect();
            let ins_idx = if let Some(bid) = before_val.as_str() {
                ids.iter()
                    .position(|x| x == bid)
                    .ok_or_else(|| StoreError::InvalidFormat("目标位置已变更，请刷新看板".into()))?
            } else {
                ids.len()
            };
            ids.insert(ins_idx, eid.clone());
            ordered_col_ids = Some(ids);
        }

        if let Some(ex) = st["tasks"].get_mut(&eid).and_then(|v| v.as_object_mut()) {
            if !title.is_empty() {
                ex.insert("title".into(), json!(title));
            }
            if body.get("note").is_some() {
                ex.insert("note".into(), json!(non_empty(body.get("note"))));
            }
            if ex.get("status").and_then(|v| v.as_str()) != Some(status.as_str()) {
                ex.remove("boardOrder");
            }
            ex.insert("status".into(), json!(status));
            if let Some(lbls) = labels {
                ex.insert("labels".into(), json!(lbls));
            } else if !ex.get("labels").map(|v| v.is_array()).unwrap_or(false) {
                ex.insert("labels".into(), json!([]));
            }
            ex.insert("updatedAt".into(), json!(now_iso()));
        }

        if let Some(ids) = ordered_col_ids {
            for (idx, tid) in ids.iter().enumerate() {
                if let Some(obj) = st["tasks"].get_mut(tid).and_then(|v| v.as_object_mut()) {
                    obj.insert("boardOrder".into(), json!(idx));
                }
            }
        }

        Ok(json!({ "ok": true, "task": st["tasks"][&eid], "created": false }))
    })
}

pub fn handle_task_delete(store: &SqliteStore, body: &Value) -> Result<Value, StoreError> {
    let id = safe_key(&non_empty(body.get("id")))?;
    if id.is_empty() {
        return Err(StoreError::InvalidFormat("必须给任务 id".into()));
    }
    store.update_store(|st| {
        let removed = st
            .get_mut("tasks")
            .and_then(|v| v.as_object_mut())
            .and_then(|m| m.remove(&id))
            .is_some();
        if let Some(sessions) = st.get_mut("sessions").and_then(|v| v.as_object_mut()) {
            for binding in sessions.values_mut() {
                if let Some(tasks) = binding.get_mut("tasks").and_then(|v| v.as_array_mut()) {
                    tasks.retain(|t| t.as_str() != Some(id.as_str()));
                }
            }
        }
        Ok(json!({ "ok": true, "removed": removed }))
    })
}

pub fn handle_status(store: &SqliteStore, body: &Value) -> Result<Value, StoreError> {
    let action = non_empty(body.get("action"));
    let id = non_empty(body.get("id"));
    store.update_store(|st| {
        if !st.get("statuses").map(|v| v.is_array()).unwrap_or(false) {
            st["statuses"] = json!([]);
        }
        let list = st["statuses"].as_array_mut().unwrap();
        if action == "add" {
            let name = non_empty(body.get("name"));
            if name.is_empty() {
                return Err(StoreError::InvalidFormat("新状态必须给名字 name".into()));
            }
            let ts = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let mut new_id = if !id.is_empty() {
                id.clone()
            } else {
                format!("s{:x}", ts)
            };
            while list.iter().any(|s| s.get("id").and_then(|v| v.as_str()) == Some(new_id.as_str())) {
                new_id.push('x');
            }
            let raw_color = non_empty(body.get("color")).to_lowercase();
            let color = if is_valid_hex_color(&raw_color) {
                raw_color
            } else {
                String::new()
            };
            list.push(json!({ "id": new_id, "name": name, "color": color }));
            return Ok(json!({ "ok": true, "statuses": st["statuses"], "id": new_id }));
        }
        if id.is_empty() {
            return Err(StoreError::InvalidFormat("必须给状态 id".into()));
        }
        let idx = list
            .iter()
            .position(|s| s.get("id").and_then(|v| v.as_str()) == Some(id.as_str()))
            .ok_or_else(|| StoreError::InvalidFormat(format!("没有这个状态：{id}")))?;
        match action.as_str() {
            "rename" => {
                let name = non_empty(body.get("name"));
                if name.is_empty() {
                    return Err(StoreError::InvalidFormat("名字不能为空".into()));
                }
                list[idx]["name"] = json!(name);
            }
            "recolor" => {
                let color = non_empty(body.get("color")).to_lowercase();
                if !color.is_empty() && !is_valid_hex_color(&color) {
                    return Err(StoreError::InvalidFormat("color 只接受 #rgb 或 #rrggbb".into()));
                }
                list[idx]["color"] = json!(color);
            }
            "move" => {
                let dir = match body.get("direction").and_then(|v| v.as_str()) {
                    Some("up") => -1isize,
                    Some("down") => 1isize,
                    _ => return Err(StoreError::InvalidFormat("direction 只能是 up 或 down".into())),
                };
                let target = idx as isize + dir;
                if target < 0 || target >= list.len() as isize {
                    return Err(StoreError::InvalidFormat("已经到头了".into()));
                }
                let item = list.remove(idx);
                list.insert(target as usize, item);
            }
            "remove" => {
                if list.len() <= 1 {
                    return Err(StoreError::InvalidFormat("至少要保留一个状态".into()));
                }
                let fallback = list
                    .iter()
                    .find(|s| s.get("id").and_then(|v| v.as_str()) != Some(id.as_str()))
                    .and_then(|s| s.get("id").and_then(|v| v.as_str()))
                    .unwrap_or("open")
                    .to_string();
                list.remove(idx);
                if let Some(tasks) = st.get_mut("tasks").and_then(|v| v.as_object_mut()) {
                    for task in tasks.values_mut() {
                        if task.get("status").and_then(|v| v.as_str()) == Some(id.as_str()) {
                            task["status"] = json!(fallback);
                            if let Some(o) = task.as_object_mut() {
                                o.remove("boardOrder");
                            }
                        }
                    }
                }
            }
            _ => {
                return Err(StoreError::InvalidFormat(
                    "action 只能是 add / rename / recolor / move / remove".into(),
                ));
            }
        }
        Ok(json!({ "ok": true, "statuses": st["statuses"] }))
    })
}

pub fn handle_label_color(store: &SqliteStore, body: &Value) -> Result<Value, StoreError> {
    let label = safe_key(&non_empty(body.get("label")))?;
    if label.is_empty() {
        return Err(StoreError::InvalidFormat("必须给标签名 label".into()));
    }
    let raw = match body.get("color") {
        Some(Value::String(s)) => s.trim().to_lowercase(),
        Some(Value::Null) => String::new(),
        _ => return Err(StoreError::InvalidFormat("color 必须是字符串或 null".into())),
    };
    if !raw.is_empty() && !is_valid_hex_color(&raw) {
        return Err(StoreError::InvalidFormat("color 只接受 #rgb 或 #rrggbb".into()));
    }
    store.update_store(|st| {
        if !st.get("labelColors").map(|v| v.is_object()).unwrap_or(false) {
            st["labelColors"] = json!({});
        }
        if raw.is_empty() {
            st["labelColors"].as_object_mut().unwrap().remove(&label);
            Ok(json!({ "ok": true, "label": label, "color": Value::Null }))
        } else {
            st["labelColors"][&label] = json!(raw);
            Ok(json!({ "ok": true, "label": label, "color": raw }))
        }
    })
}

pub fn handle_unbind(store: &SqliteStore, body: &Value) -> Result<Value, StoreError> {
    let sid = safe_key(&non_empty(body.get("sessionId")))?;
    if sid.is_empty() {
        return Err(StoreError::InvalidFormat("必须给 sessionId".into()));
    }
    store.update_store(|st| {
        let removed = st
            .get_mut("sessions")
            .and_then(|v| v.as_object_mut())
            .and_then(|m| m.remove(&sid))
            .is_some();
        Ok(json!({ "ok": true, "removed": removed }))
    })
}

pub fn clean_category_ids(raw: &Value) -> Vec<String> {
    let Some(arr) = raw.as_array() else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        let Some(s) = item.as_str() else { continue };
        let clean = s.trim();
        if clean.is_empty()
            || clean == UNCATEGORIZED_ID
            || matches!(clean, "__proto__" | "constructor" | "prototype")
        {
            continue;
        }
        if seen.insert(clean.to_string()) {
            out.push(clean.to_string());
            if out.len() >= 20 {
                break;
            }
        }
    }
    out
}

fn has_any_session_pref(o: &serde_json::Map<String, Value>) -> bool {
    o.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false)
        || o.get("archived").and_then(|v| v.as_bool()).unwrap_or(false)
        || o.get("deleted").and_then(|v| v.as_bool()).unwrap_or(false)
        || o.get("title").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false)
        || o.get("config").map(|v| !v.is_null()).unwrap_or(false)
        || o.get("category").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false)
        || o.get("categories").and_then(|v| v.as_array()).map(|a| !a.is_empty()).unwrap_or(false)
        || o.get("boardStatus").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false)
        || o.get("summary").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false)
        || o.get("tags").and_then(|v| v.as_array()).map(|a| !a.is_empty()).unwrap_or(false)
        || o.get("repos").and_then(|v| v.as_array()).map(|a| !a.is_empty()).unwrap_or(false)
}

pub fn handle_session_pref(store: &SqliteStore, body: &Value) -> Result<Value, StoreError> {
    let id = safe_key(&non_empty(body.get("sessionId")))?;
    if id.is_empty() {
        return Err(StoreError::InvalidFormat("缺少 sessionId".into()));
    }
    store.update_store(|st| {
        if !st.get("sessionPrefs").map(|v| v.is_object()).unwrap_or(false) {
            st["sessionPrefs"] = json!({});
        }
        let mut next = st["sessionPrefs"]
            .get(&id)
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();

        if let Some(b) = body.get("pinned").and_then(|v| v.as_bool()) {
            next.insert("pinned".into(), json!(b));
        }
        if let Some(b) = body.get("archived").and_then(|v| v.as_bool()) {
            next.insert("archived".into(), json!(b));
        }
        if let Some(cats_v) = body.get("categories") {
            let cats = clean_category_ids(cats_v);
            next.remove("category");
            if cats.is_empty() {
                next.remove("categories");
            } else {
                next.insert("categories".into(), json!(cats));
            }
        } else if let Some(cat_v) = body.get("category") {
            let cat = cat_v.as_str().map(str::trim).unwrap_or("");
            next.remove("category");
            if cat.is_empty() || cat == UNCATEGORIZED_ID {
                next.remove("categories");
            } else {
                safe_key(cat)?;
                next.insert("categories".into(), json!([cat]));
            }
        }
        if let Some(bs_v) = body.get("boardStatus") {
            let bs = bs_v.as_str().map(str::trim).unwrap_or("");
            if bs.is_empty() || bs == "auto" {
                next.remove("boardStatus");
                next.remove("boardStatusAt");
            } else if matches!(bs, "inbox" | "review" | "done") {
                next.insert("boardStatus".into(), json!(bs));
                next.insert("boardStatusAt".into(), json!(now_iso()));
            } else {
                return Err(StoreError::InvalidFormat(format!("无效的看板状态：{bs}")));
            }
        }
        if let Some(sum_v) = body.get("summary") {
            let sum: String = sum_v
                .as_str()
                .map(str::trim)
                .unwrap_or("")
                .chars()
                .take(400)
                .collect();
            if sum.is_empty() {
                next.remove("summary");
            } else {
                next.insert("summary".into(), json!(sum));
            }
        }
        if let Some(tags_v) = body.get("tags") {
            let tags: Vec<String> = tags_v
                .as_array()
                .map(|arr| {
                    let mut seen = HashSet::new();
                    arr.iter()
                        .filter_map(|x| x.as_str().map(|s| s.trim().chars().take(24).collect::<String>()))
                        .filter(|s| !s.is_empty() && seen.insert(s.clone()))
                        .take(12)
                        .collect()
                })
                .unwrap_or_default();
            if tags.is_empty() {
                next.remove("tags");
            } else {
                next.insert("tags".into(), json!(tags));
            }
        }
        if let Some(repos_v) = body.get("repos") {
            let repos = clean_repos(repos_v);
            if repos.is_empty() {
                next.remove("repos");
            } else {
                next.insert("repos".into(), json!(repos));
            }
        }

        let has_any = has_any_session_pref(&next);

        if has_any {
            st["sessionPrefs"][&id] = Value::Object(next);
        } else {
            st["sessionPrefs"].as_object_mut().unwrap().remove(&id);
        }
        Ok(json!({ "ok": true, "sessionPrefs": st["sessionPrefs"] }))
    })
}

pub fn handle_bind(store: &SqliteStore, body: &Value) -> Result<Value, StoreError> {
    let session_id = safe_key(&non_empty(body.get("sessionId")))?;
    let project = non_empty(body.get("project"));
    if session_id.is_empty() {
        return Err(StoreError::InvalidFormat("必须给 sessionId".into()));
    }
    if project.is_empty() {
        return Err(StoreError::InvalidFormat("必须给项目路径 project".into()));
    }
    let versions = string_list(body.get("versions"))?;
    let tasks = string_list(body.get("tasks"))?;
    let labels = string_list(body.get("labels"))?;
    let note = non_empty(body.get("note"));

    store.update_store(|st| {
        if !st.get("sessions").map(|v| v.is_object()).unwrap_or(false) {
            st["sessions"] = json!({});
        }
        let entry = ensure_project(st, &project, &non_empty(body.get("projectName")));
        let ver_ids: HashSet<String> = entry
            .get("versions")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.get("id").and_then(|v| v.as_str()).map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        for v in &versions {
            if !ver_ids.contains(v) {
                return Err(StoreError::InvalidFormat(format!(
                    "项目里没有迭代 {v}（先在面板上新建）"
                )));
            }
        }
        for tid in &tasks {
            let Some(t) = st.get("tasks").and_then(|m| m.get(tid)) else {
                return Err(StoreError::InvalidFormat(format!("没有这个需求任务：{tid}")));
            };
            if t.get("project").and_then(|v| v.as_str()) != Some(project.as_str()) {
                return Err(StoreError::InvalidFormat("任务必须属于所选项目与迭代".into()));
            }
        }
        let previous = st["sessions"].get(&session_id).cloned();
        let mut binding = previous
            .clone()
            .filter(|v| v.is_object())
            .unwrap_or_else(|| json!({ "forkFrom": Value::Null }));
        if !binding.get("forkFrom").is_some() {
            binding["forkFrom"] = Value::Null;
        }
        binding["project"] = json!(project);
        binding["versions"] = json!(versions);
        binding["tasks"] = json!(tasks);
        binding["tasksExplicit"] = json!(true);
        binding["labels"] = json!(labels);
        binding["note"] = json!(note);
        binding["boundAt"] = json!(now_iso());
        // Populate ref from <provider>:<host>:<nativeId>
        let parts: Vec<&str> = session_id.splitn(3, ':').collect();
        if parts.len() == 3 {
            binding["ref"] = json!({
                "provider": parts[0],
                "hostId": parts[1],
                "nativeId": parts[2]
            });
        }
        st["sessions"][&session_id] = binding.clone();
        Ok(json!({ "ok": true, "binding": binding }))
    })
}

pub fn handle_fork_record(store: &SqliteStore, body: &Value) -> Result<Value, StoreError> {
    let child_id = safe_key(&non_empty(body.get("childId")))?;
    let parent_id = safe_key(&non_empty(body.get("parentId")))?;
    if child_id.is_empty() || parent_id.is_empty() {
        return Err(StoreError::InvalidFormat("必须给 childId 和 parentId".into()));
    }
    let at_seq = body.get("atSeq").and_then(|v| v.as_i64()).filter(|n| *n >= 0);
    let req_project = non_empty(body.get("project"));
    let req_versions = string_list(body.get("versions"))?;
    let req_tasks = string_list(body.get("tasks"))?;

    store.update_store(|st| {
        if !st.get("sessions").map(|v| v.is_object()).unwrap_or(false) {
            st["sessions"] = json!({});
        }
        let parent = st["sessions"].get(&parent_id).cloned();
        let project = if !req_project.is_empty() {
            req_project
        } else {
            parent
                .as_ref()
                .and_then(|p| p.get("project"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        };
        let versions = if !req_versions.is_empty() {
            req_versions
        } else {
            parent
                .as_ref()
                .and_then(|p| p.get("versions"))
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default()
        };
        let mut existing = st["sessions"].get(&child_id).cloned().unwrap_or_else(|| {
            json!({
                "project": project,
                "versions": versions,
                "tasks": req_tasks,
                "labels": parent.as_ref().and_then(|p| p.get("labels")).cloned().unwrap_or_else(|| json!([])),
                "note": "",
                "forkFrom": Value::Null,
                "boundAt": now_iso(),
            })
        });
        existing["forkFrom"] = json!({
            "sessionId": parent_id,
            "atSeq": at_seq,
            "at": now_iso()
        });
        if !project.is_empty() {
            existing["project"] = json!(project);
        }
        if !versions.is_empty() {
            existing["versions"] = json!(versions);
        }
        existing["tasks"] = json!(req_tasks);
        if !req_tasks.is_empty() {
            existing["tasksExplicit"] = json!(true);
        }
        st["sessions"][&child_id] = existing.clone();
        Ok(json!({ "ok": true, "binding": existing }))
    })
}

pub const UNASSIGNED_REPO_ID: &str = "__no_repo__";

pub fn clean_repos(raw: &Value) -> Vec<String> {
    let Some(arr) = raw.as_array() else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        let name = item
            .as_str()
            .or_else(|| item.get("name").and_then(|v| v.as_str()))
            .map(|s| s.trim().chars().take(64).collect::<String>())
            .unwrap_or_default();
        if name.is_empty() || name == UNASSIGNED_REPO_ID || !seen.insert(name.clone()) {
            continue;
        }
        out.push(name);
        if out.len() >= 12 {
            break;
        }
    }
    out
}

pub fn scan_sub_repos(workspace: &str) -> Vec<Value> {
    let clean = workspace.trim();
    if clean.is_empty() {
        return Vec::new();
    }
    let root = std::path::Path::new(clean);
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with('.')
            || matches!(name, "node_modules" | "dist" | "target" | "out" | "outputs" | "build")
        {
            continue;
        }
        // A git repo or git worktree has a `.git` directory or file inside.
        if path.join(".git").exists() {
            out.push(json!({
                "name": name,
                "path": path.to_string_lossy().to_string(),
                "source": "git"
            }));
        }
    }
    out.sort_by(|a, b| {
        let an = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let bn = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
        an.to_lowercase().cmp(&bn.to_lowercase())
    });
    out
}

fn merge_repo_lists(saved: &[Value], scanned: &[Value]) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in saved {
        let name = item
            .as_str()
            .or_else(|| item.get("name").and_then(|v| v.as_str()))
            .map(str::trim)
            .unwrap_or("");
        if name.is_empty() || name == UNASSIGNED_REPO_ID || !seen.insert(name.to_string()) {
            continue;
        }
        let path = item
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let source = item
            .get("source")
            .and_then(|v| v.as_str())
            .unwrap_or("git")
            .to_string();
        out.push(json!({ "name": name, "path": path, "source": source }));
    }
    for item in scanned {
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if name.is_empty() || name == UNASSIGNED_REPO_ID || !seen.insert(name.to_string()) {
            continue;
        }
        out.push(item.clone());
    }
    out.sort_by(|a, b| {
        let an = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let bn = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
        an.to_lowercase().cmp(&bn.to_lowercase())
    });
    out
}

pub fn handle_workspace_repos_get(store: &SqliteStore, workspace: &str) -> Result<Value, StoreError> {
    let ws_key = workspace_category_key(workspace);
    if ws_key.is_empty() {
        return Ok(json!({ "workspace": workspace, "repos": [], "candidates": [] }));
    }
    let st = store.read_fresh_snapshot()?;
    let saved_arr = st
        .get("workspaceRepos")
        .and_then(|m| m.get(&ws_key))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let repos = merge_repo_lists(&saved_arr, &[]);
    let candidates = scan_sub_repos(workspace);
    Ok(json!({
        "workspace": workspace,
        "repos": repos,
        "candidates": candidates,
        "scannedCount": candidates.len()
    }))
}

pub fn handle_workspace_repos_post(
    store: &SqliteStore,
    body: &Value,
    session_ws_map: &std::collections::HashMap<String, String>,
) -> Result<Value, StoreError> {
    let action = non_empty(body.get("action"));
    let workspace = non_empty(body.get("workspace"));
    let ws_key = workspace_category_key(&workspace);
    if ws_key.is_empty() {
        return Err(StoreError::InvalidFormat("必须指定工作区路径 workspace".into()));
    }
    safe_key(&ws_key)?;
    let scanned = if action == "scan" || action == "add" {
        scan_sub_repos(&workspace)
    } else {
        Vec::new()
    };

    store.update_store(|st| {
        if !st.get("workspaceRepos").map(|v| v.is_object()).unwrap_or(false) {
            st["workspaceRepos"] = json!({});
        }
        let existing_saved = st["workspaceRepos"]
            .get(&ws_key)
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let next_list = match action.as_str() {
            "scan" => merge_repo_lists(&existing_saved, &scanned),
            "add" => {
                let name: String = non_empty(body.get("name")).chars().take(64).collect();
                if name.is_empty() || name == UNASSIGNED_REPO_ID {
                    return Err(StoreError::InvalidFormat("仓库/模块名称不能为空".into()));
                }
                let path = non_empty(body.get("path"));
                let source = {
                    let s = non_empty(body.get("source"));
                    if s == "git" { "git" } else { "manual" }
                };
                merge_repo_lists(&existing_saved, &[json!({ "name": name, "path": path, "source": source })])
            }
            "remove" => {
                let name = non_empty(body.get("name"));
                if name.is_empty() {
                    return Err(StoreError::InvalidFormat("缺少要删除的仓库名 name".into()));
                }
                let filtered: Vec<Value> = existing_saved
                    .into_iter()
                    .filter(|item| {
                        item.as_str()
                            .or_else(|| item.get("name").and_then(|v| v.as_str()))
                            != Some(name.as_str())
                    })
                    .collect();
                // Clear removed repo from sessions inside this workspace
                let sessions_obj = st.get("sessions").and_then(|v| v.as_object()).cloned();
                if let Some(prefs) = st.get_mut("sessionPrefs").and_then(|v| v.as_object_mut()) {
                    let mut empty_keys = Vec::new();
                    for (sid, pref) in prefs.iter_mut() {
                        let s_ws = session_ws_map
                            .get(sid)
                            .cloned()
                            .or_else(|| {
                                sessions_obj
                                    .as_ref()
                                    .and_then(|m| m.get(sid))
                                    .and_then(|b| b.get("project"))
                                    .and_then(|v| v.as_str())
                                    .map(workspace_category_key)
                            })
                            .unwrap_or_default();
                        if s_ws != ws_key {
                            continue;
                        }
                        if let Some(arr) = pref.get("repos").and_then(|v| v.as_array()).cloned() {
                            let kept: Vec<Value> = arr
                                .into_iter()
                                .filter(|x| x.as_str() != Some(name.as_str()))
                                .collect();
                            if let Some(o) = pref.as_object_mut() {
                                if kept.is_empty() {
                                    o.remove("repos");
                                } else {
                                    o.insert("repos".into(), Value::Array(kept));
                                }
                                let has_any = has_any_session_pref(o);
                                if !has_any {
                                    empty_keys.push(sid.clone());
                                }
                            }
                        }
                    }
                    for k in empty_keys {
                        prefs.remove(&k);
                    }
                }
                filtered
            }
            _ => {
                return Err(StoreError::InvalidFormat(
                    "action 只能是 scan / add / remove".into(),
                ));
            }
        };

        st["workspaceRepos"][&ws_key] = Value::Array(next_list.clone());
        Ok(json!({
            "ok": true,
            "workspace": workspace,
            "repos": next_list,
            "workspaceRepos": st["workspaceRepos"]
        }))
    })
}

pub fn handle_categories(store: &SqliteStore, body: &Value) -> Result<Value, StoreError> {
    handle_categories_with_sessions(store, body, &std::collections::HashMap::new())
}

pub fn handle_categories_with_sessions(
    store: &SqliteStore,
    body: &Value,
    session_ws_map: &std::collections::HashMap<String, String>,
) -> Result<Value, StoreError> {
    let action = non_empty(body.get("action"));
    let workspace = non_empty(body.get("workspace"));
    let ws_key = workspace_category_key(&workspace);

    store.update_store(|st| {
        if !st.get("workspaceCategories").map(|v| v.is_object()).unwrap_or(false) {
            st["workspaceCategories"] = json!({});
        }
        if !ws_key.is_empty() {
            safe_key(&ws_key)?;
        }

        let mut list: Vec<Value> = if !ws_key.is_empty() {
            st["workspaceCategories"]
                .get(&ws_key)
                .and_then(|v| v.as_array())
                .cloned()
                .or_else(|| st.get("categories").and_then(|v| v.as_array()).cloned())
                .unwrap_or_else(|| default_categories().as_array().unwrap().clone())
        } else {
            st.get("categories")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_else(|| default_categories().as_array().unwrap().clone())
        };

        let id = non_empty(body.get("id"));
        match action.as_str() {
            "add" => {
                let name: String = non_empty(body.get("name")).chars().take(24).collect();
                if name.is_empty() {
                    return Err(StoreError::InvalidFormat("分类名称不能为空".into()));
                }
                let ts = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                let mut new_id = if !id.is_empty() {
                    safe_key(&id)?
                } else {
                    format!("cat_{:x}", ts)
                };
                while new_id == UNCATEGORIZED_ID
                    || list.iter().any(|c| c.get("id").and_then(|v| v.as_str()) == Some(new_id.as_str()))
                {
                    new_id.push('x');
                }
                let raw_color = non_empty(body.get("color")).to_lowercase();
                let color = if is_valid_hex_color(&raw_color) {
                    raw_color
                } else {
                    "#6366f1".into()
                };
                list.push(json!({ "id": new_id, "name": name, "color": color }));
            }
            "reset" => {
                if !ws_key.is_empty() {
                    st["workspaceCategories"].as_object_mut().unwrap().remove(&ws_key);
                    let cats = st
                        .get("categories")
                        .cloned()
                        .unwrap_or_else(default_categories);
                    return Ok(json!({
                        "ok": true,
                        "workspace": workspace,
                        "categories": cats,
                        "workspaceCategories": st["workspaceCategories"]
                    }));
                } else {
                    list = default_categories().as_array().unwrap().clone();
                }
            }
            "rename" | "recolor" | "move" | "remove" => {
                if id.is_empty() {
                    return Err(StoreError::InvalidFormat("缺少分类 id".into()));
                }
                let idx = list
                    .iter()
                    .position(|c| c.get("id").and_then(|v| v.as_str()) == Some(id.as_str()))
                    .ok_or_else(|| StoreError::InvalidFormat(format!("没有这个分类：{id}")))?;
                match action.as_str() {
                    "rename" => {
                        let name: String = non_empty(body.get("name")).chars().take(24).collect();
                        if name.is_empty() {
                            return Err(StoreError::InvalidFormat("分类名称不能为空".into()));
                        }
                        list[idx]["name"] = json!(name);
                    }
                    "recolor" => {
                        let color = non_empty(body.get("color")).to_lowercase();
                        if !is_valid_hex_color(&color) {
                            return Err(StoreError::InvalidFormat("颜色只接受 #rgb 或 #rrggbb".into()));
                        }
                        list[idx]["color"] = json!(color);
                    }
                    "move" => {
                        let delta = match body.get("direction").and_then(|v| v.as_str()) {
                            Some("up") => -1isize,
                            Some("down") => 1isize,
                            _ => return Err(StoreError::InvalidFormat("direction 只能是 up 或 down".into())),
                        };
                        let target = idx as isize + delta;
                        if target < 0 || target >= list.len() as isize {
                            return Err(StoreError::InvalidFormat("已经到头了".into()));
                        }
                        let item = list.remove(idx);
                        list.insert(target as usize, item);
                    }
                    "remove" => {
                        list.remove(idx);
                        let sessions_obj = st.get("sessions").and_then(|v| v.as_object()).cloned();
                        let ws_cats_obj = st
                            .get("workspaceCategories")
                            .and_then(|v| v.as_object())
                            .cloned();
                        if let Some(prefs) = st.get_mut("sessionPrefs").and_then(|v| v.as_object_mut()) {
                            let mut empty_keys = Vec::new();
                            for (sid, pref) in prefs.iter_mut() {
                                let matches_legacy = pref.get("category").and_then(|v| v.as_str()) == Some(id.as_str());
                                let matches_arr = pref
                                    .get("categories")
                                    .and_then(|v| v.as_array())
                                    .map(|a| a.iter().any(|x| x.as_str() == Some(id.as_str())))
                                    .unwrap_or(false);
                                if !matches_legacy && !matches_arr {
                                    continue;
                                }
                                let s_ws = session_ws_map
                                    .get(sid)
                                    .cloned()
                                    .or_else(|| {
                                        sessions_obj
                                            .as_ref()
                                            .and_then(|m| m.get(sid))
                                            .and_then(|b| b.get("project"))
                                            .and_then(|v| v.as_str())
                                            .map(workspace_category_key)
                                    })
                                    .unwrap_or_default();
                                let matches_scope = if !ws_key.is_empty() {
                                    s_ws == ws_key
                                } else {
                                    !(
                                        !s_ws.is_empty()
                                            && ws_cats_obj
                                                .as_ref()
                                                .and_then(|m| m.get(&s_ws))
                                                .map(|v| v.is_array())
                                                .unwrap_or(false)
                                    )
                                };
                                if !matches_scope {
                                    continue;
                                }
                                if let Some(o) = pref.as_object_mut() {
                                    if matches_legacy {
                                        o.remove("category");
                                    }
                                    if matches_arr {
                                        if let Some(arr) = o.get("categories").and_then(|v| v.as_array()).cloned() {
                                            let kept: Vec<Value> = arr
                                                .into_iter()
                                                .filter(|x| x.as_str() != Some(id.as_str()))
                                                .collect();
                                            if kept.is_empty() {
                                                o.remove("categories");
                                            } else {
                                                o.insert("categories".into(), Value::Array(kept));
                                            }
                                        }
                                    }
                                    if !has_any_session_pref(o) {
                                        empty_keys.push(sid.clone());
                                    }
                                }
                            }
                            for k in empty_keys {
                                prefs.remove(&k);
                            }
                        }
                    }
                    _ => {}
                }
            }
            _ => {
                return Err(StoreError::InvalidFormat(
                    "action 只能是 add / rename / recolor / move / remove / reset".into(),
                ));
            }
        }

        let next_val = Value::Array(list);
        if !ws_key.is_empty() {
            st["workspaceCategories"][&ws_key] = next_val.clone();
        } else {
            st["categories"] = next_val.clone();
        }
        Ok(json!({
            "ok": true,
            "workspace": workspace,
            "categories": next_val,
            "workspaceCategories": st["workspaceCategories"]
        }))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn ledger_project_version_task_reorder_and_session_pref_work() {
        let dir = tempdir().unwrap();
        let store = SqliteStore::open(dir.path()).unwrap();

        let p = handle_project(
            &store,
            &json!({ "project": "D:\\DemoRepo", "name": "Demo", "initialVersion": "v1" }),
        )
        .unwrap();
        assert_eq!(p["ok"], true);

        let t1 = handle_task(
            &store,
            &json!({ "project": "D:\\DemoRepo", "version": "v1", "title": "Task A", "status": "open" }),
        )
        .unwrap();
        let t2 = handle_task(
            &store,
            &json!({ "project": "D:\\DemoRepo", "version": "v1", "title": "Task B", "status": "open" }),
        )
        .unwrap();
        let id1 = t1["task"]["id"].as_str().unwrap().to_string();
        let id2 = t2["task"]["id"].as_str().unwrap().to_string();

        // Move Task B before Task A
        let moved = handle_task(
            &store,
            &json!({
                "id": id2,
                "project": "D:\\DemoRepo",
                "version": "v1",
                "status": "open",
                "beforeId": id1
            }),
        )
        .unwrap();
        assert_eq!(moved["task"]["boardOrder"], 0);

        let pref = handle_session_pref(
            &store,
            &json!({ "sessionId": "agy:local:abc", "pinned": true, "tags": ["rust", "perf"] }),
        )
        .unwrap();
        assert_eq!(pref["sessionPrefs"]["agy:local:abc"]["pinned"], true);
    }

    #[test]
    fn handle_bind_preserves_assembly_and_relay_fields() {
        let dir = tempdir().unwrap();
        let store = SqliteStore::open(dir.path()).unwrap();
        handle_project(
            &store,
            &json!({ "project": "D:\\DemoRepo", "name": "Demo", "initialVersion": "v2" }),
        )
        .unwrap();
        store
            .update_store(|st| {
                st["sessions"]["agy:local:s1"] = json!({
                    "project": "D:\\OldRepo",
                    "assembly": { "mode": "custom", "specialistIds": ["a1"] },
                    "backendSlots": { "codex": "codex:local:c1" },
                    "activeBackend": { "engine": "codex", "sessionId": "codex:local:c1" },
                    "relaySegments": [{ "engine": "agy" }],
                    "hadOrchestratorHistory": true
                });
                Ok(())
            })
            .unwrap();

        let res = handle_bind(
            &store,
            &json!({
                "sessionId": "agy:local:s1",
                "project": "D:\\DemoRepo",
                "versions": ["v2"],
                "labels": ["backend"],
                "note": "keep fields"
            }),
        )
        .unwrap();
        let b = &res["binding"];
        assert_eq!(b["project"], "D:\\DemoRepo");
        assert_eq!(b["labels"], json!(["backend"]));
        assert_eq!(b["assembly"]["mode"], "custom");
        assert_eq!(b["backendSlots"]["codex"], "codex:local:c1");
        assert_eq!(b["activeBackend"]["engine"], "codex");
        assert_eq!(b["relaySegments"].as_array().unwrap().len(), 1);
        assert_eq!(b["hadOrchestratorHistory"], true);
    }
}
