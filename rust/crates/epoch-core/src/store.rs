use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("台账格式错误: {0}")]
    InvalidFormat(String),
    #[error("台账已更新，请刷新后重试 (expected rev {expected}, actual rev {actual})")]
    RevisionConflict { expected: i64, actual: i64 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqliteStoreStats {
    pub db_path: String,
    pub json_path: String,
    pub journal_mode: String,
    pub version: i64,
    pub revision: i64,
    pub db_bytes: u64,
    pub projects_count: i64,
    pub tasks_count: i64,
    pub sessions_count: i64,
    pub delegations_count: i64,
    pub last_json_sync_ms: i64,
}

const BUCKET_KEYS: &[&str] = &[
    "projects",
    "tasks",
    "sessions",
    "sessionPrefs",
    "rules",
    "projectRules",
    "providers",
    "mcpServers",
    "agents",
    "orchestrators",
    "delegations",
    "labelColors",
    "categories",
    "workspaceCategories",
    "workspaceRepos",
    "statuses",
    "operations",
    "merges",
    "imports",
    "settings",
];

pub fn empty_store_value() -> Value {
    json!({
        "version": 5,
        "revision": 0,
        "projects": {},
        "tasks": {},
        "sessions": {},
        "sessionPrefs": {},
        "rules": {},
        "projectRules": {},
        "providers": {},
        "mcpServers": {},
        "agents": {},
        "orchestrators": {},
        "delegations": {},
        "labelColors": {},
        "categories": [],
        "workspaceCategories": {},
        "workspaceRepos": {},
        "statuses": [
            { "id": "open", "name": "", "color": "" },
            { "id": "review", "name": "", "color": "" },
            { "id": "coding", "name": "", "color": "" },
            { "id": "integration", "name": "", "color": "" },
            { "id": "testing", "name": "", "color": "" },
            { "id": "release", "name": "", "color": "" }
        ],
        "operations": {},
        "merges": {},
        "imports": [],
        "settings": {}
    })
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn file_mtime_ms(path: &Path) -> Option<i64> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    Some(dur.as_millis() as i64)
}

#[derive(Clone)]
pub struct SqliteStore {
    directory: PathBuf,
    db_path: PathBuf,
    json_path: PathBuf,
    conn: Arc<Mutex<Connection>>,
}

impl SqliteStore {
    pub fn open(directory: impl AsRef<Path>) -> Result<Self, StoreError> {
        let dir = directory.as_ref().to_path_buf();
        fs::create_dir_all(&dir)?;
        let db_path = dir.join("epoch.db");
        let json_path = dir.join("store.json");

        let conn = Connection::open(&db_path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "busy_timeout", 15000i64)?;
        conn.pragma_update(None, "temp_store", "MEMORY")?;

        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS buckets (
                name TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS idx_sessions (
                id TEXT PRIMARY KEY,
                project TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL DEFAULT '',
                task_id TEXT NOT NULL DEFAULT '',
                orchestrator_id TEXT NOT NULL DEFAULT '',
                orchestrator_enabled INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS idx_tasks (
                id TEXT PRIMARY KEY,
                project TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL DEFAULT '',
                sort_order INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS idx_delegations (
                id TEXT PRIMARY KEY,
                parent_session_id TEXT NOT NULL DEFAULT '',
                child_session_id TEXT NOT NULL DEFAULT '',
                agent_id TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT '',
                started_at TEXT NOT NULL DEFAULT ''
            );

            CREATE INDEX IF NOT EXISTS idx_sessions_project ON idx_sessions(project);
            CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON idx_tasks(project, status);
            CREATE INDEX IF NOT EXISTS idx_delegations_parent ON idx_delegations(parent_session_id);
            CREATE INDEX IF NOT EXISTS idx_delegations_child ON idx_delegations(child_session_id);
            "#,
        )?;

        let store = Self {
            directory: dir,
            db_path,
            json_path,
            conn: Arc::new(Mutex::new(conn)),
        };

        // Ensure initial meta and sync from existing store.json if present
        store.sync_from_json_if_newer()?;
        Ok(store)
    }

    pub fn directory(&self) -> &Path {
        &self.directory
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn json_path(&self) -> &Path {
        &self.json_path
    }

    /// Losslessly synchronize `~/.dev-epoch-workbench/store.json` into SQLite WAL
    /// whenever `store.json` has been updated by the Node engine (or on first boot).
    pub fn sync_from_json_if_newer(&self) -> Result<bool, StoreError> {
        let Some(mtime_ms) = file_mtime_ms(&self.json_path) else {
            return Ok(false);
        };

        let last_sync_ms = {
            let conn = self.conn.lock().expect("sqlite mutex poisoned");
            conn.query_row(
                "SELECT value FROM meta WHERE key = 'last_json_mtime_ms'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(-1)
        };

        if mtime_ms <= last_sync_ms {
            return Ok(false);
        }

        let raw = fs::read_to_string(&self.json_path)?;
        let parsed: Value = serde_json::from_str(&raw)?;
        self.import_full_snapshot(&parsed, Some(mtime_ms))?;
        Ok(true)
    }

    pub fn import_full_snapshot(
        &self,
        snapshot: &Value,
        source_mtime_ms: Option<i64>,
    ) -> Result<(), StoreError> {
        let obj = snapshot
            .as_object()
            .ok_or_else(|| StoreError::InvalidFormat("root must be JSON object".into()))?;
        let version = obj.get("version").and_then(|v| v.as_i64()).unwrap_or(5);
        let revision = obj.get("revision").and_then(|v| v.as_i64()).unwrap_or(0);
        let ts = now_ms();

        let mut conn = self.conn.lock().expect("sqlite mutex poisoned");
        let tx = conn.transaction()?;

        tx.execute(
            "INSERT INTO meta(key, value) VALUES ('version', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![version.to_string()],
        )?;
        tx.execute(
            "INSERT INTO meta(key, value) VALUES ('revision', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![revision.to_string()],
        )?;
        tx.execute(
            "INSERT INTO meta(key, value) VALUES ('last_json_sync_ms', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![ts.to_string()],
        )?;
        if let Some(mtime) = source_mtime_ms {
            tx.execute(
                "INSERT INTO meta(key, value) VALUES ('last_json_mtime_ms', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![mtime.to_string()],
            )?;
        }

        let seed = empty_store_value();
        let seed_obj = seed.as_object().unwrap();
        for key in BUCKET_KEYS {
            let val = obj
                .get(*key)
                .or_else(|| seed_obj.get(*key))
                .cloned()
                .unwrap_or(Value::Null);
            let payload = serde_json::to_string(&val)?;
            tx.execute(
                "INSERT INTO buckets(name, payload, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(name) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at",
                params![*key, payload, ts],
            )?;
        }

        // Rebuild lightweight secondary index tables inside the same atomic transaction
        tx.execute("DELETE FROM idx_sessions", [])?;
        if let Some(sessions) = obj.get("sessions").and_then(|v| v.as_object()) {
            let mut stmt = tx.prepare(
                "INSERT INTO idx_sessions(id, project, title, task_id, orchestrator_id, orchestrator_enabled, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )?;
            for (sid, s) in sessions {
                let project = s.get("project").and_then(|v| v.as_str()).unwrap_or("");
                let title = s.get("title").and_then(|v| v.as_str()).unwrap_or("");
                let task_id = s.get("taskId").and_then(|v| v.as_str()).unwrap_or("");
                let orch_id = s
                    .get("orchestratorId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let orch_on = s
                    .get("orchestratorEnabled")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false) as i64;
                let updated = s.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
                stmt.execute(params![sid, project, title, task_id, orch_id, orch_on, updated])?;
            }
        }

        tx.execute("DELETE FROM idx_tasks", [])?;
        if let Some(tasks) = obj.get("tasks").and_then(|v| v.as_object()) {
            let mut stmt = tx.prepare(
                "INSERT INTO idx_tasks(id, project, status, title, sort_order) VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            for (tid, t) in tasks {
                let project = t.get("project").and_then(|v| v.as_str()).unwrap_or("");
                let status = t.get("status").and_then(|v| v.as_str()).unwrap_or("");
                let title = t.get("title").and_then(|v| v.as_str()).unwrap_or("");
                let order = t.get("order").and_then(|v| v.as_i64()).unwrap_or(0);
                stmt.execute(params![tid, project, status, title, order])?;
            }
        }

        tx.execute("DELETE FROM idx_delegations", [])?;
        if let Some(delegations) = obj.get("delegations").and_then(|v| v.as_object()) {
            let mut stmt = tx.prepare(
                "INSERT INTO idx_delegations(id, parent_session_id, child_session_id, agent_id, status, started_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?;
            for (did, d) in delegations {
                let parent = d
                    .get("parentSessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let child = d
                    .get("childSessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let agent = d.get("agentId").and_then(|v| v.as_str()).unwrap_or("");
                let status = d.get("status").and_then(|v| v.as_str()).unwrap_or("");
                let started = d.get("startedAt").and_then(|v| v.as_str()).unwrap_or("");
                stmt.execute(params![did, parent, child, agent, status, started])?;
            }
        }

        tx.commit()?;
        Ok(())
    }

    pub fn read_snapshot(&self) -> Result<Value, StoreError> {
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let version = conn
            .query_row("SELECT value FROM meta WHERE key = 'version'", [], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(5);
        let revision = conn
            .query_row("SELECT value FROM meta WHERE key = 'revision'", [], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);

        let mut map = match empty_store_value() {
            Value::Object(m) => m,
            _ => Map::new(),
        };
        map.insert("version".into(), Value::from(version));
        map.insert("revision".into(), Value::from(revision));

        let mut stmt = conn.prepare("SELECT name, payload FROM buckets")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (name, payload) = row?;
            if let Ok(parsed) = serde_json::from_str::<Value>(&payload) {
                map.insert(name, parsed);
            }
        }
        Ok(Value::Object(map))
    }

    pub fn read_fresh_snapshot(&self) -> Result<Value, StoreError> {
        let _ = self.sync_from_json_if_newer();
        self.read_snapshot()
    }

    /// Atomic transactional update:
    /// 1. Syncs latest `store.json` if external worker touched it.
    /// 2. Applies `updater` to the snapshot.
    /// 3. Increments `revision` and commits to SQLite WAL (`epoch.db`).
    /// 4. Atomically mirrors to `store.json` (with `.bak`) so legacy/Phase-1 workers stay 100% consistent.
    pub fn update_store<F, R>(&self, updater: F) -> Result<R, StoreError>
    where
        F: FnOnce(&mut Value) -> Result<R, StoreError>,
    {
        let _ = self.sync_from_json_if_newer();
        let mut snap = self.read_snapshot()?;
        let out = updater(&mut snap)?;

        let cur_rev = snap.get("revision").and_then(|v| v.as_i64()).unwrap_or(0);
        if let Some(obj) = snap.as_object_mut() {
            obj.insert("version".into(), Value::from(5));
            obj.insert("revision".into(), Value::from(cur_rev + 1));
        }

        // Atomic mirror write to store.json (temp + fsync + .bak + rename)
        fs::create_dir_all(&self.directory)?;
        let tmp = self
            .directory
            .join(format!("store.json.{}.tmp", std::process::id()));
        {
            let mut f = File::create(&tmp)?;
            let serialized = serde_json::to_string_pretty(&snap)?;
            f.write_all(serialized.as_bytes())?;
            f.sync_all()?;
        }
        if self.json_path.exists() {
            let bak = self.directory.join("store.json.bak");
            let _ = fs::copy(&self.json_path, &bak);
        }
        fs::rename(&tmp, &self.json_path)?;
        let mtime = file_mtime_ms(&self.json_path);

        self.import_full_snapshot(&snap, mtime)?;
        Ok(out)
    }

    pub fn write_snapshot(&self, mut next: Value) -> Result<Value, StoreError> {
        let expected_rev = next.get("revision").and_then(|v| v.as_i64()).unwrap_or(0);
        let actual_rev = {
            let conn = self.conn.lock().expect("sqlite mutex poisoned");
            conn.query_row("SELECT value FROM meta WHERE key = 'revision'", [], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0)
        };
        if expected_rev != actual_rev {
            return Err(StoreError::RevisionConflict {
                expected: expected_rev,
                actual: actual_rev,
            });
        }
        if let Some(obj) = next.as_object_mut() {
            obj.insert("version".into(), Value::from(5));
            obj.insert("revision".into(), Value::from(actual_rev + 1));
        }
        self.import_full_snapshot(&next, None)?;
        Ok(next)
    }

    pub fn stats(&self) -> Result<SqliteStoreStats, StoreError> {
        let _ = self.sync_from_json_if_newer();
        let conn = self.conn.lock().expect("sqlite mutex poisoned");
        let journal_mode: String = conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap_or_else(|_| "unknown".into());
        let get_meta_i64 = |k: &str, default: i64| -> i64 {
            conn.query_row("SELECT value FROM meta WHERE key = ?1", [k], |r| {
                r.get::<_, String>(0)
            })
            .optional()
            .ok()
            .flatten()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(default)
        };
        let projects_count = conn
            .query_row(
                "SELECT payload FROM buckets WHERE name = 'projects'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.as_object().map(|o| o.len() as i64))
            .unwrap_or(0);
        let tasks_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM idx_tasks", [], |r| r.get(0))
            .unwrap_or(0);
        let sessions_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM idx_sessions", [], |r| r.get(0))
            .unwrap_or(0);
        let delegations_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM idx_delegations", [], |r| r.get(0))
            .unwrap_or(0);
        let db_bytes = fs::metadata(&self.db_path).map(|m| m.len()).unwrap_or(0);

        Ok(SqliteStoreStats {
            db_path: self.db_path.display().to_string(),
            json_path: self.json_path.display().to_string(),
            journal_mode,
            version: get_meta_i64("version", 5),
            revision: get_meta_i64("revision", 0),
            db_bytes,
            projects_count,
            tasks_count,
            sessions_count,
            delegations_count,
            last_json_sync_ms: get_meta_i64("last_json_sync_ms", 0),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn sqlite_wal_imports_store_json_and_tracks_revision() {
        let dir = tempdir().unwrap();
        let seed = json!({
            "version": 5,
            "revision": 7,
            "projects": { "D:\\Repo": { "name": "Repo" } },
            "tasks": { "t1": { "project": "D:\\Repo", "status": "coding", "title": "Build Rust core", "order": 1 } },
            "sessions": { "agy:local:s1": { "project": "D:\\Repo", "title": "Chat 1", "orchestratorEnabled": true } },
            "delegations": { "d1": { "parentSessionId": "agy:local:s1", "childSessionId": "codex:local:c1", "agentId": "coder", "status": "completed" } }
        });
        fs::write(
            dir.path().join("store.json"),
            serde_json::to_string_pretty(&seed).unwrap(),
        )
        .unwrap();

        let store = SqliteStore::open(dir.path()).unwrap();
        let stats = store.stats().unwrap();
        assert_eq!(stats.journal_mode.to_lowercase(), "wal");
        assert_eq!(stats.revision, 7);
        assert_eq!(stats.projects_count, 1);
        assert_eq!(stats.tasks_count, 1);
        assert_eq!(stats.sessions_count, 1);
        assert_eq!(stats.delegations_count, 1);

        let snap = store.read_snapshot().unwrap();
        assert_eq!(snap["revision"], 7);
        assert_eq!(snap["sessions"]["agy:local:s1"]["title"], "Chat 1");

        let updated = store.write_snapshot(snap).unwrap();
        assert_eq!(updated["revision"], 8);

        // Stale revision must fail
        let stale = json!({ "version": 5, "revision": 7 });
        assert!(matches!(
            store.write_snapshot(stale),
            Err(StoreError::RevisionConflict {
                expected: 7,
                actual: 8
            })
        ));
    }

    #[test]
    fn persists_settings_bucket_across_updates_and_reopen() {
        let dir = tempdir().unwrap();
        let store = SqliteStore::open(dir.path()).unwrap();
        store
            .update_store(|st| {
                st["settings"]["defaultPermissionMode"] = json!("auto");
                Ok(())
            })
            .unwrap();

        let snap = store.read_fresh_snapshot().unwrap();
        assert_eq!(snap["settings"]["defaultPermissionMode"], "auto");

        let reopened = SqliteStore::open(dir.path()).unwrap();
        let snap2 = reopened.read_fresh_snapshot().unwrap();
        assert_eq!(snap2["settings"]["defaultPermissionMode"], "auto");

        // Clearing the setting persists too
        reopened
            .update_store(|st| {
                if let Some(obj) = st["settings"].as_object_mut() {
                    obj.remove("defaultPermissionMode");
                }
                Ok(())
            })
            .unwrap();
        let snap3 = reopened.read_fresh_snapshot().unwrap();
        assert!(snap3["settings"].get("defaultPermissionMode").is_none());
    }
}
