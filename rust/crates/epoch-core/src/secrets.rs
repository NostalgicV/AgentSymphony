use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use thiserror::Error;

#[derive(Debug, Error)]
pub enum SecretsError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

pub fn mask_secret(value: &str) -> String {
    let s = value.trim();
    if s.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= 8 {
        return "****".to_string();
    }
    let head: String = chars[..3].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}****{tail}")
}

#[derive(Debug, Clone)]
pub struct SecretsStore {
    directory: PathBuf,
    file: PathBuf,
}

impl SecretsStore {
    pub fn new(directory: impl AsRef<Path>) -> Self {
        let dir = directory.as_ref().to_path_buf();
        let file = dir.join("secrets.json");
        Self {
            directory: dir,
            file,
        }
    }

    pub fn file_path(&self) -> &Path {
        &self.file
    }

    fn read_all(&self) -> BTreeMap<String, String> {
        let Ok(raw) = fs::read_to_string(&self.file) else {
            return BTreeMap::new();
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            return BTreeMap::new();
        };
        let Some(obj) = val.as_object() else {
            return BTreeMap::new();
        };
        obj.iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
            .collect()
    }

    fn write_all(&self, map: &BTreeMap<String, String>) -> Result<(), SecretsError> {
        fs::create_dir_all(&self.directory)?;
        let tmp = self
            .directory
            .join(format!("secrets.json.{}.tmp", std::process::id()));
        {
            let mut f = File::create(&tmp)?;
            let serialized = serde_json::to_string_pretty(map)?;
            f.write_all(serialized.as_bytes())?;
            f.sync_all()?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp, &self.file)?;
        Ok(())
    }

    pub fn get(&self, key: &str) -> String {
        if key.is_empty() {
            return String::new();
        }
        self.read_all().remove(key).unwrap_or_default()
    }

    pub fn has(&self, key: &str) -> bool {
        !self.get(key).is_empty()
    }

    pub fn masked(&self, key: &str) -> String {
        mask_secret(&self.get(key))
    }

    pub fn set(&self, key: &str, value: &str) -> Result<(), SecretsError> {
        if key.is_empty() {
            return Ok(());
        }
        let mut all = self.read_all();
        let clean = value.trim();
        if clean.is_empty() {
            all.remove(key);
        } else {
            all.insert(key.to_string(), clean.to_string());
        }
        self.write_all(&all)
    }

    pub fn delete(&self, key: &str) -> Result<(), SecretsError> {
        if key.is_empty() {
            return Ok(());
        }
        let mut all = self.read_all();
        if all.remove(key).is_some() {
            self.write_all(&all)?;
        }
        Ok(())
    }

    pub fn delete_prefix(&self, prefix: &str) -> Result<(), SecretsError> {
        if prefix.is_empty() {
            return Ok(());
        }
        let mut all = self.read_all();
        let before = all.len();
        all.retain(|k, _| !k.starts_with(prefix));
        if all.len() != before {
            self.write_all(&all)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn mask_and_crud_work() {
        assert_eq!(mask_secret(""), "");
        assert_eq!(mask_secret("12345678"), "****");
        assert_eq!(mask_secret("sk-abcdefgh1234"), "sk-****1234");

        let dir = tempdir().unwrap();
        let store = SecretsStore::new(dir.path());
        assert!(!store.has("provider:p1"));
        store.set("provider:p1", "  sk-secret-9999  ").unwrap();
        assert_eq!(store.get("provider:p1"), "sk-secret-9999");
        assert_eq!(store.masked("provider:p1"), "sk-****9999");
        store.set("mcp:s1:TOKEN", "tok-123456789").unwrap();
        store.delete_prefix("mcp:s1:").unwrap();
        assert!(!store.has("mcp:s1:TOKEN"));
        store.delete("provider:p1").unwrap();
        assert!(!store.has("provider:p1"));
    }
}
