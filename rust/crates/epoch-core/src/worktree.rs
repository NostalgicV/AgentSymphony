use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

use crate::workspace_tools::{get_workspace_diff, is_git_repo, run_git, WorkspaceDiffResult};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub run_id: String,
    pub repo_cwd: String,
    pub worktree_path: String,
    pub branch: String,
    pub base_commit: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeApplyResult {
    pub ok: bool,
    pub method: String,
    pub applied_files: Vec<String>,
    pub message: String,
}

fn sanitize_slug(raw: &str) -> String {
    let s: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = s.trim_matches('-');
    if trimmed.is_empty() {
        "wt".to_string()
    } else {
        trimmed.chars().take(36).collect()
    }
}

fn repo_bucket(repo_cwd: &str) -> String {
    let name = Path::new(repo_cwd)
        .file_name()
        .map(|n| sanitize_slug(&n.to_string_lossy()))
        .unwrap_or_else(|| "repo".into());
    let mut hasher = DefaultHasher::new();
    repo_cwd.to_lowercase().replace('\\', "/").hash(&mut hasher);
    format!("{name}-{:08x}", (hasher.finish() & 0xffff_ffff) as u32)
}

fn git_bytes(cwd: &str, args: &[&str], stdin_data: Option<&[u8]>) -> Result<Vec<u8>, String> {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if stdin_data.is_some() {
        cmd.stdin(Stdio::piped());
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 git：{e}"))?;
    if let Some(bytes) = stdin_data {
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(bytes)
                .map_err(|e| format!("写入 git stdin 失败：{e}"))?;
        }
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("等待 git 失败：{e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("git {:?} 失败（exit {:?}）", args, out.status.code())
        } else {
            stderr
        });
    }
    Ok(out.stdout)
}

/// Create an isolated Git worktree outside the user's repo directory for parallel write tasks.
pub fn create_worktree(
    repo_cwd: &str,
    run_id: &str,
    worktrees_root: &Path,
) -> Result<WorktreeInfo, String> {
    let repo_trimmed = repo_cwd.trim();
    if repo_trimmed.is_empty() || !Path::new(repo_trimmed).is_absolute() || !Path::new(repo_trimmed).is_dir() {
        return Err("仓库路径无效，无法创建 Worktree".into());
    }
    if !is_git_repo(repo_trimmed) {
        return Err("当前目录不是 Git 仓库，已回退至互斥锁模式".into());
    }
    let base_commit = run_git(repo_trimmed, &["rev-parse", "--verify", "HEAD"])
        .map(|s| s.trim().to_string())
        .map_err(|_| "Git 仓库尚无初始提交（HEAD），无法创建 Worktree".to_string())?;

    let top_level = run_git(repo_trimmed, &["rev-parse", "--show-toplevel"])
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| repo_trimmed.to_string());

    let run_slug = sanitize_slug(run_id);
    let branch = format!("epoch-wt/{run_slug}");
    let target_dir: PathBuf = worktrees_root.join(repo_bucket(&top_level)).join(&run_slug);
    if let Some(parent) = target_dir.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建 Worktree 父目录失败：{e}"))?;
    }
    if target_dir.exists() {
        let _ = remove_worktree(&top_level, &target_dir.to_string_lossy(), &branch, true);
    }

    let wt_str = target_dir.to_string_lossy().to_string();
    git_bytes(
        &top_level,
        &["worktree", "add", "-b", &branch, &wt_str, &base_commit],
        None,
    )
    .map_err(|e| format!("创建 Git Worktree 失败：{e}"))?;

    Ok(WorktreeInfo {
        run_id: run_id.to_string(),
        repo_cwd: top_level,
        worktree_path: wt_str,
        branch,
        base_commit,
        status: "active".to_string(),
    })
}

/// Inspect changes in a worktree relative to its base commit (supports uncommitted + untracked + committed).
pub fn get_worktree_diff(worktree_path: &str, base_commit: &str) -> WorkspaceDiffResult {
    let mut diff = get_workspace_diff(worktree_path);
    if !diff.is_git || base_commit.trim().is_empty() {
        return diff;
    }
    // If the specialist committed its work on the worktree branch, compare against base_commit directly.
    if diff.total_files == 0 {
        let ahead = run_git(worktree_path, &["rev-list", "--count", &format!("{base_commit}..HEAD")])
            .ok()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .unwrap_or(0);
        if ahead > 0 {
            if let Ok(names_raw) = run_git(worktree_path, &["diff", "--name-status", base_commit, "HEAD"]) {
                let mut files = Vec::new();
                for line in names_raw.lines() {
                    let parts: Vec<&str> = line.split('\t').collect();
                    if parts.len() < 2 {
                        continue;
                    }
                    let status_ch = parts[0].chars().next().unwrap_or('M');
                    let rel = parts.last().copied().unwrap_or("").replace('\\', "/");
                    let patch = run_git(
                        worktree_path,
                        &["diff", "--no-color", "--unified=3", base_commit, "HEAD", "--", &rel],
                    )
                    .unwrap_or_default();
                    let added = patch
                        .lines()
                        .filter(|l| l.starts_with('+') && !l.starts_with("+++"))
                        .count();
                    let removed = patch
                        .lines()
                        .filter(|l| l.starts_with('-') && !l.starts_with("---"))
                        .count();
                    files.push(crate::workspace_tools::WorkspaceDiffFile {
                        path: rel,
                        orig_path: None,
                        status: match status_ch {
                            'A' => "added",
                            'D' => "deleted",
                            _ => "modified",
                        }
                        .to_string(),
                        untracked: false,
                        added,
                        removed,
                        patch,
                    });
                }
                diff.total_files = files.len();
                diff.total_added = files.iter().map(|f| f.added).sum();
                diff.total_removed = files.iter().map(|f| f.removed).sum();
                diff.files = files;
            }
        }
    }
    diff
}

/// Collect untracked (non-ignored) relative file paths inside a worktree.
fn list_untracked_files(wt_path: &str) -> Vec<String> {
    let Ok(bytes) = git_bytes(
        wt_path,
        &["ls-files", "--others", "--exclude-standard", "-z"],
        None,
    ) else {
        return Vec::new();
    };
    String::from_utf8_lossy(&bytes)
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(|s| s.replace('\\', "/"))
        .collect()
}

/// Apply changes from an isolated worktree cleanly into the main repo without destroying local work.
pub fn apply_worktree_to_repo(
    repo_cwd: &str,
    worktree_path: &str,
    branch: &str,
    base_commit: &str,
) -> Result<WorktreeApplyResult, String> {
    if !Path::new(worktree_path).is_dir() {
        return Err("Worktree 目录已不存在，无法合入".into());
    }
    let wt_diff = get_workspace_diff(worktree_path);
    let untracked = list_untracked_files(worktree_path);
    let has_uncommitted = wt_diff.total_files > 0 || !untracked.is_empty();
    let ahead = if !base_commit.trim().is_empty() {
        run_git(
            worktree_path,
            &["rev-list", "--count", &format!("{base_commit}..HEAD")],
        )
        .ok()
        .and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(0)
    } else {
        0
    };

    if !has_uncommitted && ahead == 0 {
        return Ok(WorktreeApplyResult {
            ok: true,
            method: "noop".into(),
            applied_files: Vec::new(),
            message: "该 Worktree 内没有产生代码变更".into(),
        });
    }

    // Case 1: Specialist committed on its branch and working tree is clean -> merge branch
    if !has_uncommitted && ahead > 0 {
        let main_status = run_git(repo_cwd, &["status", "--porcelain"]).unwrap_or_default();
        if !main_status.trim().is_empty() {
            // Fall back to patch apply so we never block or clobber user's uncommitted changes
            let patch = git_bytes(
                worktree_path,
                &["diff", "--binary", &format!("{base_commit}..HEAD")],
                None,
            )?;
            git_bytes(repo_cwd, &["apply", "--check", "--whitespace=nowarn", "-"], Some(&patch))
                .map_err(|e| format!("与主仓库当前未提交改动存在冲突，请先处理冲突：{e}"))?;
            git_bytes(repo_cwd, &["apply", "--whitespace=nowarn", "-"], Some(&patch))?;
            let files: Vec<String> = get_worktree_diff(worktree_path, base_commit)
                .files
                .into_iter()
                .map(|f| f.path)
                .collect();
            return Ok(WorktreeApplyResult {
                ok: true,
                method: "patch".into(),
                applied_files: files,
                message: "已以补丁方式安全合入主仓库".into(),
            });
        }
        git_bytes(repo_cwd, &["merge", "--no-edit", branch], None)
            .map_err(|e| format!("合并分支 {branch} 失败：{e}"))?;
        let files: Vec<String> = get_worktree_diff(worktree_path, base_commit)
            .files
            .into_iter()
            .map(|f| f.path)
            .collect();
        return Ok(WorktreeApplyResult {
            ok: true,
            method: "merge".into(),
            applied_files: files,
            message: format!("已将分支 {branch} 合并回主仓库"),
        });
    }

    // Case 2: Uncommitted edits / untracked files (most common for coding specialists)
    let mut applied_files = Vec::new();
    let patch_bytes = git_bytes(
        worktree_path,
        &["diff", "--binary", "HEAD"],
        None,
    )?;
    if !patch_bytes.is_empty() {
        git_bytes(
            repo_cwd,
            &["apply", "--check", "--whitespace=nowarn", "-"],
            Some(&patch_bytes),
        )
        .map_err(|e| format!("合入补丁冲突检测未通过，已保留 Worktree 供手动查看：{e}"))?;
        git_bytes(
            repo_cwd,
            &["apply", "--whitespace=nowarn", "-"],
            Some(&patch_bytes),
        )
        .map_err(|e| format!("应用补丁失败：{e}"))?;
        for f in &wt_diff.files {
            if !f.untracked {
                applied_files.push(f.path.clone());
            }
        }
    }

    // Pre-check untracked files so we never silently overwrite differing files in main repo
    for rel in &untracked {
        let src = Path::new(worktree_path).join(rel);
        let dst = Path::new(repo_cwd).join(rel);
        if dst.exists() {
            let src_b = fs::read(&src).map_err(|e| format!("读取新增文件失败 ({rel})：{e}"))?;
            let dst_b = fs::read(&dst).map_err(|e| format!("读取主仓库同名文件失败 ({rel})：{e}"))?;
            if src_b != dst_b {
                return Err(format!("主仓库已存在同名且内容不同的未跟踪文件：{rel}，请手动合并"));
            }
        }
    }
    for rel in &untracked {
        let src = Path::new(worktree_path).join(rel);
        let dst = Path::new(repo_cwd).join(rel);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建目标目录失败 ({rel})：{e}"))?;
        }
        fs::copy(&src, &dst).map_err(|e| format!("复制新增文件失败 ({rel})：{e}"))?;
        applied_files.push(rel.clone());
    }

    applied_files.sort();
    applied_files.dedup();
    Ok(WorktreeApplyResult {
        ok: true,
        method: "patch".into(),
        applied_files,
        message: "已将 Worktree 改动安全合入主仓库".into(),
    })
}

/// Remove a worktree directory cleanly and optionally delete its temporary branch.
pub fn remove_worktree(
    repo_cwd: &str,
    worktree_path: &str,
    branch: &str,
    delete_branch: bool,
) -> Result<(), String> {
    if !worktree_path.trim().is_empty() {
        let _ = git_bytes(repo_cwd, &["worktree", "remove", "--force", worktree_path], None);
        if Path::new(worktree_path).exists() {
            let _ = fs::remove_dir_all(worktree_path);
        }
    }
    let _ = git_bytes(repo_cwd, &["worktree", "prune"], None);
    if delete_branch && branch.starts_with("epoch-wt/") {
        let _ = git_bytes(repo_cwd, &["branch", "-D", branch], None);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init_temp_repo() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        let r = repo.to_string_lossy().to_string();
        git_bytes(&r, &["init"], None).unwrap();
        git_bytes(&r, &["config", "user.email", "test@epoch.local"], None).unwrap();
        git_bytes(&r, &["config", "user.name", "Epoch Test"], None).unwrap();
        fs::write(repo.join("hello.txt"), "line1\nline2\n").unwrap();
        git_bytes(&r, &["add", "."], None).unwrap();
        git_bytes(&r, &["commit", "-m", "init"], None).unwrap();
        (tmp, repo)
    }

    #[test]
    fn worktree_isolates_parallel_edits_and_applies_cleanly() {
        let (tmp, repo) = init_temp_repo();
        let repo_str = repo.to_string_lossy().to_string();
        let wt_root = tmp.path().join("worktrees");

        let wt_a = create_worktree(&repo_str, "del-a", &wt_root).unwrap();
        let wt_b = create_worktree(&repo_str, "del-b", &wt_root).unwrap();
        assert_ne!(wt_a.worktree_path, wt_b.worktree_path);
        assert_ne!(wt_a.branch, wt_b.branch);

        // Edit tracked file in wt_a & add new file in wt_b concurrently without touching main repo
        fs::write(Path::new(&wt_a.worktree_path).join("hello.txt"), "line1\nline2-updated\n").unwrap();
        fs::write(Path::new(&wt_b.worktree_path).join("new_feature.rs"), "pub fn ok() -> bool { true }\n").unwrap();
        assert_eq!(
            fs::read_to_string(repo.join("hello.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "line1\nline2\n"
        );
        assert!(!repo.join("new_feature.rs").exists());

        let diff_a = get_worktree_diff(&wt_a.worktree_path, &wt_a.base_commit);
        assert_eq!(diff_a.total_files, 1);
        assert_eq!(diff_a.files[0].path, "hello.txt");

        let applied_a = apply_worktree_to_repo(&repo_str, &wt_a.worktree_path, &wt_a.branch, &wt_a.base_commit).unwrap();
        assert!(applied_a.ok);
        assert_eq!(
            fs::read_to_string(repo.join("hello.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "line1\nline2-updated\n"
        );

        let applied_b = apply_worktree_to_repo(&repo_str, &wt_b.worktree_path, &wt_b.branch, &wt_b.base_commit).unwrap();
        assert!(applied_b.ok);
        assert!(repo.join("new_feature.rs").exists());

        remove_worktree(&repo_str, &wt_a.worktree_path, &wt_a.branch, true).unwrap();
        remove_worktree(&repo_str, &wt_b.worktree_path, &wt_b.branch, true).unwrap();
        assert!(!Path::new(&wt_a.worktree_path).exists());
        assert!(!Path::new(&wt_b.worktree_path).exists());
    }

    #[test]
    fn worktree_rejects_non_git_directory_gracefully() {
        let tmp = tempfile::tempdir().unwrap();
        let plain = tmp.path().join("plain");
        fs::create_dir_all(&plain).unwrap();
        let err = create_worktree(&plain.to_string_lossy(), "del-x", &tmp.path().join("wts")).unwrap_err();
        assert!(err.contains("Git"));
    }
}
