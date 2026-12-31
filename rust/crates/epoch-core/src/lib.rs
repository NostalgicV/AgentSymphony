pub mod ledger;
pub mod merge;
pub mod rules;
pub mod secrets;
pub mod store;
pub mod transcript;
pub mod wb_audit;
pub mod workspace_tools;
pub mod worktree;

use std::path::PathBuf;

/// Resolve the workbench data directory (`DEV_EPOCH_WORKBENCH_HOME` or `~/.dev-epoch-workbench`).
pub fn default_data_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("DEV_EPOCH_WORKBENCH_HOME") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".dev-epoch-workbench")
}
