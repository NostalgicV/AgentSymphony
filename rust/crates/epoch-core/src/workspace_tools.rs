use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use url::Url;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Error)]
pub enum WorkspaceError {
    #[error("{0}")]
    Message(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "dist",
    "build",
    ".next",
    ".nuxt",
    "coverage",
    ".cache",
    ".turbo",
    ".parcel-cache",
    ".preview-data",
    ".venv",
    "venv",
    "__pycache__",
    "target",
];

const SKIP_BINARY_EXTS: &[&str] = &[
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".pdf", ".zip", ".jar", ".war",
    ".class", ".exe", ".dll", ".so", ".dylib", ".woff", ".woff2", ".ttf", ".eot", ".mp3", ".mp4",
    ".lock", ".map",
];

fn normalize_slashes(p: &str) -> String {
    p.replace('\\', "/")
}

fn clean_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub fn assert_inside_workspace(cwd: &str, rel_path: &str) -> Result<(PathBuf, String), WorkspaceError> {
    let cwd_trimmed = cwd.trim();
    if cwd_trimmed.is_empty() || !Path::new(cwd_trimmed).is_absolute() {
        return Err(WorkspaceError::Message("工作区路径必须是绝对路径".into()));
    }
    let rel_trimmed = rel_path.trim();
    if rel_trimmed.is_empty() {
        return Err(WorkspaceError::Message("文件路径不能为空".into()));
    }
    let root = clean_lexical(Path::new(cwd_trimmed));
    let joined = clean_lexical(&root.join(rel_trimmed));
    let rel = joined
        .strip_prefix(&root)
        .map_err(|_| WorkspaceError::Message("不允许访问工作区之外的路径".into()))?;
    let rel_str = normalize_slashes(&rel.to_string_lossy());
    if rel_str.is_empty() || rel_str.starts_with("..") {
        return Err(WorkspaceError::Message("不允许访问工作区之外的路径".into()));
    }
    Ok((joined, rel_str))
}

fn score_match(rel_path: &str, query: &str) -> f64 {
    if query.is_empty() {
        return 100.0 - (rel_path.len() as f64 * 0.2).min(80.0);
    }
    let q = query.to_lowercase();
    let path_low = rel_path.to_lowercase();
    let name_low = path_low.rsplit('/').next().unwrap_or(&path_low);
    if name_low == q {
        return 1000.0;
    }
    if name_low.starts_with(&q) {
        return 800.0 - name_low.len() as f64;
    }
    if let Some(pos) = name_low.find(&q) {
        return 600.0 - pos as f64;
    }
    if let Some(pos) = path_low.find(&q) {
        return 400.0 - pos as f64;
    }
    // Subsequence fuzzy check
    let mut q_chars = q.chars().peekable();
    for ch in path_low.chars() {
        if let Some(&qc) = q_chars.peek() {
            if ch == qc {
                q_chars.next();
            }
        } else {
            break;
        }
    }
    if q_chars.peek().is_none() {
        return 200.0 - path_low.len() as f64 * 0.3;
    }
    -1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceFileEntry {
    pub path: String,
    pub name: String,
    pub dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFilesResult {
    pub cwd: String,
    pub files: Vec<WorkspaceFileEntry>,
    pub is_git: bool,
    pub total: usize,
}

fn walk_repo_files(root: &Path, max_files: usize) -> Vec<String> {
    let mut results = Vec::with_capacity(max_files.min(1024));
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .parents(true)
        .filter_entry(|ent| {
            if ent.depth() == 0 {
                return true;
            }
            if let Some(name) = ent.file_name().to_str() {
                if ent.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
                    if IGNORED_DIRS.contains(&name) || name.starts_with(".git") {
                        return false;
                    }
                }
            }
            true
        });

    for entry in builder.build().flatten() {
        if results.len() >= max_files {
            break;
        }
        if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
            continue;
        }
        if let Ok(rel) = entry.path().strip_prefix(root) {
            let s = normalize_slashes(&rel.to_string_lossy());
            if !s.is_empty() {
                results.push(s);
            }
        }
    }
    results
}

fn has_git_marker(root: &Path) -> bool {
    let mut cur = Some(root);
    while let Some(dir) = cur {
        if dir.join(".git").exists() {
            return true;
        }
        cur = dir.parent();
    }
    false
}

/// High-speed in-process file enumeration & fuzzy ranking (zero external process spawn).
pub fn list_workspace_files(cwd: &str, query: &str, limit: usize) -> WorkspaceFilesResult {
    let cwd_trimmed = cwd.trim();
    let root = Path::new(cwd_trimmed);
    if cwd_trimmed.is_empty() || !root.is_absolute() || !root.is_dir() {
        return WorkspaceFilesResult {
            cwd: cwd_trimmed.to_string(),
            files: Vec::new(),
            is_git: false,
            total: 0,
        };
    }

    let is_git = has_git_marker(root);
    let all_paths = walk_repo_files(root, 6000);
    let total = all_paths.len();
    let q = query.trim();

    let mut ranked: Vec<(String, f64)> = all_paths
        .into_iter()
        .filter_map(|p| {
            let s = score_match(&p, q);
            if s >= 0.0 {
                Some((p, s))
            } else {
                None
            }
        })
        .collect();

    ranked.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.0.cmp(&b.0))
    });

    let cap = limit.clamp(1, 80);
    let files = ranked
        .into_iter()
        .take(cap)
        .map(|(rel_path, _)| {
            let (dir, name) = match rel_path.rsplit_once('/') {
                Some((d, n)) => (d.to_string(), n.to_string()),
                None => (String::new(), rel_path.clone()),
            };
            WorkspaceFileEntry {
                path: rel_path,
                name,
                dir,
            }
        })
        .collect();

    WorkspaceFilesResult {
        cwd: cwd_trimmed.to_string(),
        files,
        is_git,
        total,
    }
}

/// High-speed in-process full-repo text search using `ignore` walker.
pub fn search_workspace_text(
    cwd: &str,
    query: &str,
    file_filter: &str,
    max_hits: usize,
) -> String {
    let q = query.trim();
    let root = Path::new(cwd.trim());
    if q.is_empty() || cwd.trim().is_empty() || !root.is_absolute() {
        return "搜索关键词为空或工作区无效".into();
    }
    if !root.is_dir() {
        return format!("工作区目录不存在：{cwd}");
    }

    let clean_filter = file_filter.trim().to_lowercase();
    let limit = max_hits.clamp(10, 120);
    let q_lower = q.to_lowercase();

    let all_paths = walk_repo_files(root, 12000);
    let mut hits = Vec::new();
    let mut scanned = 0usize;

    for rel_path in all_paths {
        if hits.len() >= limit {
            break;
        }
        if !clean_filter.is_empty() && !rel_path.to_lowercase().contains(&clean_filter) {
            continue;
        }
        let lower = rel_path.to_lowercase();
        if SKIP_BINARY_EXTS.iter().any(|ext| lower.ends_with(ext)) || lower.ends_with(".min.js") {
            continue;
        }
        let abs = root.join(&rel_path);
        let Ok(meta) = fs::metadata(&abs) else {
            continue;
        };
        if !meta.is_file() || meta.len() == 0 || meta.len() > 512 * 1024 {
            continue;
        }
        scanned += 1;
        let Ok(bytes) = fs::read(&abs) else {
            continue;
        };
        let sample_len = bytes.len().min(2048);
        if bytes[..sample_len].contains(&0) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let mut file_hits = 0usize;
        for (idx, line) in text.lines().enumerate() {
            if line.to_lowercase().contains(&q_lower) {
                let preview: String = line.trim().chars().take(180).collect();
                hits.push(format!("{rel_path}:{}: {preview}", idx + 1));
                file_hits += 1;
                if hits.len() >= limit || file_hits >= 8 {
                    break;
                }
            }
        }
    }

    if hits.is_empty() {
        format!("未在工作区（已扫描 {scanned} 个源码文件）找到匹配「{query}」的内容")
    } else {
        hits.join("\n")
    }
}

fn image_mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        ".png" => Some("image/png"),
        ".jpg" | ".jpeg" => Some("image/jpeg"),
        ".webp" => Some("image/webp"),
        ".gif" => Some("image/gif"),
        ".svg" => Some("image/svg+xml"),
        ".bmp" => Some("image/bmp"),
        ".ico" => Some("image/x-icon"),
        _ => None,
    }
}

fn decode_local_path(raw_path: &str, cwd: &str) -> Result<PathBuf, WorkspaceError> {
    let mut clean = raw_path.trim().to_string();
    if clean.is_empty() {
        return Err(WorkspaceError::Message("文件路径不能为空".into()));
    }
    if clean.to_lowercase().starts_with("file://") {
        let without_hash = clean.split('#').next().unwrap_or(&clean);
        if let Ok(url) = Url::parse(without_hash) {
            if let Ok(pb) = url.to_file_path() {
                return Ok(clean_lexical(&pb));
            }
        }
        clean = without_hash
            .trim_start_matches("file:///")
            .trim_start_matches("file://")
            .to_string();
    } else if let Some((before, _)) = clean.split_once('#') {
        clean = before.to_string();
    }

    // Handle leading `/D:/...` on Windows
    let bytes = clean.as_bytes();
    if bytes.len() >= 4
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && (bytes[3] == b'/' || bytes[3] == b'\\')
    {
        clean = clean[1..].to_string();
    }

    let p = PathBuf::from(&clean);
    if p.is_absolute() {
        Ok(clean_lexical(&p))
    } else if !cwd.trim().is_empty() && Path::new(cwd.trim()).is_absolute() {
        Ok(clean_lexical(&Path::new(cwd.trim()).join(&p)))
    } else {
        Err(WorkspaceError::Message("请提供绝对文件路径".into()))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryPreview {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPathPreview {
    pub kind: String,
    pub path: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ext: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entries: Option<Vec<DirEntryPreview>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

pub fn preview_local_path(raw_path: &str, cwd: &str) -> Result<LocalPathPreview, WorkspaceError> {
    let abs = decode_local_path(raw_path, cwd)?;
    let abs_str = abs.to_string_lossy().to_string();
    let name = abs
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| abs_str.clone());

    let Ok(meta) = fs::metadata(&abs) else {
        return Ok(LocalPathPreview {
            kind: "missing".into(),
            path: abs_str,
            name,
            ext: None,
            size: None,
            mime_type: None,
            data_url: None,
            text: None,
            line_count: None,
            truncated: None,
            entries: None,
            total: None,
            message: Some("文件或目录不存在，可能已被移动或删除".into()),
        });
    };

    if meta.is_dir() {
        let mut raw_entries = Vec::new();
        if let Ok(rd) = fs::read_dir(&abs) {
            for ent in rd.flatten() {
                raw_entries.push(ent);
            }
        }
        let total = raw_entries.len();
        let mut entries: Vec<DirEntryPreview> = raw_entries
            .into_iter()
            .take(200)
            .map(|ent| {
                let child = ent.path();
                let is_dir = ent.file_type().map(|t| t.is_dir()).unwrap_or(false);
                let size = if is_dir {
                    0
                } else {
                    ent.metadata().map(|m| m.len()).unwrap_or(0)
                };
                DirEntryPreview {
                    name: ent.file_name().to_string_lossy().to_string(),
                    path: child.to_string_lossy().to_string(),
                    is_dir,
                    size,
                }
            })
            .collect();
        entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
        return Ok(LocalPathPreview {
            kind: "directory".into(),
            path: abs_str,
            name,
            ext: None,
            size: None,
            mime_type: None,
            data_url: None,
            text: None,
            line_count: None,
            truncated: None,
            entries: Some(entries),
            total: Some(total),
            message: None,
        });
    }

    let ext = abs
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    let size = meta.len();

    if let Some(mime) = image_mime_for_ext(&ext) {
        if size > 8 * 1024 * 1024 {
            return Ok(LocalPathPreview {
                kind: "binary".into(),
                path: abs_str,
                name,
                ext: Some(ext),
                size: Some(size),
                mime_type: None,
                data_url: None,
                text: None,
                line_count: None,
                truncated: None,
                entries: None,
                total: None,
                message: Some("图片体积超过 8MB，请点击下方在系统默认程序中打开".into()),
            });
        }
        let buf = fs::read(&abs)?;
        let data_url = format!("data:{mime};base64,{}", BASE64.encode(&buf));
        return Ok(LocalPathPreview {
            kind: "image".into(),
            path: abs_str,
            name,
            ext: Some(ext),
            size: Some(size),
            mime_type: Some(mime.into()),
            data_url: Some(data_url),
            text: None,
            line_count: None,
            truncated: None,
            entries: None,
            total: None,
            message: None,
        });
    }

    const MAX_TEXT_BYTES: usize = 262_144;
    let buf = fs::read(&abs)?;
    let sample_len = buf.len().min(8192);
    if buf[..sample_len].contains(&0) {
        return Ok(LocalPathPreview {
            kind: "binary".into(),
            path: abs_str,
            name,
            ext: Some(ext),
            size: Some(size),
            mime_type: None,
            data_url: None,
            text: None,
            line_count: None,
            truncated: None,
            entries: None,
            total: None,
            message: Some("该格式文件暂不支持预览".into()),
        });
    }

    let truncated = buf.len() > MAX_TEXT_BYTES;
    let slice = &buf[..buf.len().min(MAX_TEXT_BYTES)];
    let text = String::from_utf8_lossy(slice).to_string();
    let line_count = text.split('\n').count();
    let kind = if ext == ".md" || ext == ".markdown" {
        "markdown"
    } else {
        "text"
    };

    Ok(LocalPathPreview {
        kind: kind.into(),
        path: abs_str,
        name,
        ext: Some(ext),
        size: Some(size),
        mime_type: None,
        data_url: None,
        text: Some(text),
        line_count: Some(line_count),
        truncated: Some(truncated),
        entries: None,
        total: None,
        message: None,
    })
}

fn strip_windows_verbatim_prefix(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        path.to_string()
    }
}

pub fn normalize_os_path_str(raw_path: &str, cwd: &str) -> Result<String, WorkspaceError> {
    let abs = decode_local_path(raw_path, cwd)?;
    let mut s = strip_windows_verbatim_prefix(&abs.to_string_lossy());
    if cfg!(windows) {
        s = s.replace('/', "\\");
        // Trim trailing backslash except for drive roots like `D:\`
        while s.len() > 3 && s.ends_with('\\') {
            s.pop();
        }
    }
    Ok(s)
}

pub fn open_local_path(raw_path: &str, cwd: &str) -> Result<String, WorkspaceError> {
    let normalized = normalize_os_path_str(raw_path, cwd)?;
    if normalized.contains('"') {
        return Err(WorkspaceError::Message("路径包含非法字符".into()));
    }
    let target = Path::new(&normalized);
    if !target.exists() {
        return Err(WorkspaceError::Message(format!("路径不存在：{normalized}")));
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("explorer.exe");
        cmd.raw_arg(format!("\"{normalized}\""));
        cmd.spawn()?;
        Ok(normalized)
    }
    #[cfg(not(windows))]
    {
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        Command::new(opener).arg(&normalized).spawn()?;
        Ok(normalized)
    }
}

pub fn reveal_local_path(raw_path: &str, cwd: &str) -> Result<String, WorkspaceError> {
    let normalized = normalize_os_path_str(raw_path, cwd)?;
    if normalized.contains('"') {
        return Err(WorkspaceError::Message("路径包含非法字符".into()));
    }
    let target = Path::new(&normalized);
    #[cfg(windows)]
    {
        let mut cmd = Command::new("explorer.exe");
        if target.is_dir() {
            cmd.raw_arg(format!("\"{normalized}\""));
        } else if target.exists() {
            // IMPORTANT: Do NOT wrap `/select,` inside quotes — Explorer expects `/select,"<path>"`
            cmd.raw_arg(format!("/select,\"{normalized}\""));
        } else {
            let existing_parent = target
                .ancestors()
                .skip(1)
                .find(|p| p.exists())
                .map(|p| strip_windows_verbatim_prefix(&p.to_string_lossy()).replace('/', "\\"))
                .ok_or_else(|| WorkspaceError::Message(format!("文件及上级目录均不存在：{normalized}")))?;
            cmd.raw_arg(format!("\"{existing_parent}\""));
            cmd.spawn()?;
            return Ok(existing_parent);
        }
        cmd.spawn()?;
        Ok(normalized)
    }
    #[cfg(not(windows))]
    {
        let dir = if target.is_dir() {
            target
        } else {
            target.parent().unwrap_or(target)
        };
        let dir_str = dir.to_string_lossy().to_string();
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        Command::new(opener).arg(&dir_str).spawn()?;
        Ok(dir_str)
    }
}

pub(crate) fn run_git(cwd: &str, args: &[&str]) -> Result<String, WorkspaceError> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(cwd);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let output = cmd.output()?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(WorkspaceError::Message(if err.is_empty() {
            format!("git {:?} exited with {}", args, output.status)
        } else {
            err
        }));
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

pub(crate) fn is_git_repo(cwd: &str) -> bool {
    run_git(cwd, &["rev-parse", "--is-inside-work-tree"])
        .map(|s| s.trim() == "true")
        .unwrap_or(false)
}

#[derive(Debug, Clone)]
struct PorcelainEntry {
    path: String,
    orig_path: Option<String>,
    status: String,
    untracked: bool,
}

fn parse_porcelain_z(raw: &str) -> Vec<PorcelainEntry> {
    let mut entries = Vec::new();
    let tokens: Vec<&str> = raw.split('\0').collect();
    let mut i = 0;
    while i < tokens.len() {
        let tok = tokens[i];
        if tok.len() >= 4 {
            let bytes = tok.as_bytes();
            let x = bytes[0] as char;
            let y = bytes[1] as char;
            let file_path = &tok[3..];
            let mut orig_path = None;
            if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
                i += 1;
                if i < tokens.len() && !tokens[i].is_empty() {
                    orig_path = Some(normalize_slashes(tokens[i]));
                }
            }
            let untracked = x == '?' && y == '?';
            let status = if untracked {
                "?"
            } else if x == 'A' || y == 'A' {
                "A"
            } else if x == 'D' || y == 'D' {
                "D"
            } else if x == 'R' || y == 'R' {
                "R"
            } else {
                "M"
            };
            entries.push(PorcelainEntry {
                path: normalize_slashes(file_path),
                orig_path,
                status: status.to_string(),
                untracked,
            });
        }
        i += 1;
    }
    entries
}

fn split_unified_diff_by_file(diff_text: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if diff_text.is_empty() {
        return map;
    }
    let mut current_key: Option<String> = None;
    let mut current_buf = String::new();

    for line in diff_text.lines() {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            if let Some(key) = current_key.take() {
                map.insert(key, current_buf.trim_end().to_string());
                current_buf.clear();
            }
            let key = rest
                .split_once(" b/")
                .map(|(_, b)| b)
                .unwrap_or(rest)
                .trim_matches('"');
            current_key = Some(normalize_slashes(key));
        }
        if current_key.is_some() {
            current_buf.push_str(line);
            current_buf.push('\n');
        }
    }
    if let Some(key) = current_key {
        map.insert(key, current_buf.trim_end().to_string());
    }
    map
}

fn count_patch_stats(patch: &str) -> (usize, usize) {
    let mut added = 0;
    let mut removed = 0;
    for line in patch.lines() {
        if line.starts_with("+++")
            || line.starts_with("---")
            || line.starts_with("@@")
            || line.starts_with("diff --git")
        {
            continue;
        }
        if line.starts_with('+') {
            added += 1;
        } else if line.starts_with('-') {
            removed += 1;
        }
    }
    (added, removed)
}

fn synthesize_untracked_patch(cwd: &str, rel_path: &str) -> (String, usize) {
    let Ok((abs, _)) = assert_inside_workspace(cwd, rel_path) else {
        return (String::new(), 0);
    };
    let Ok(meta) = fs::metadata(&abs) else {
        return (String::new(), 0);
    };
    if !meta.is_file() {
        return (String::new(), 0);
    }
    if meta.len() > 100_000 {
        return (
            format!(
                "--- /dev/null\n+++ b/{rel_path}\n@@ -0,0 +1 @@\n+[新文件过大 ({} bytes)，暂不展开正文]",
                meta.len()
            ),
            0,
        );
    }
    let Ok(buf) = fs::read(&abs) else {
        return (String::new(), 0);
    };
    if buf.contains(&0) {
        return (
            format!(
                "--- /dev/null\n+++ b/{rel_path}\n@@ -0,0 +1 @@\n+[二进制新文件 ({} bytes)]",
                meta.len()
            ),
            0,
        );
    }
    let text = String::from_utf8_lossy(&buf);
    let lines: Vec<&str> = text.lines().collect();
    let total = lines.len();
    let mut patch = format!("--- /dev/null\n+++ b/{rel_path}\n@@ -0,0 +1,{total} @@\n");
    for (idx, l) in lines.iter().take(400).enumerate() {
        if idx > 0 {
            patch.push('\n');
        }
        patch.push('+');
        patch.push_str(l);
    }
    if total > 400 {
        patch.push_str(&format!("\n+... (其余 {} 行已省略)", total - 400));
    }
    (patch, total)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDiffFile {
    pub path: String,
    pub orig_path: Option<String>,
    pub status: String,
    pub untracked: bool,
    pub added: usize,
    pub removed: usize,
    pub patch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDiffResult {
    pub cwd: String,
    pub is_git: bool,
    pub branch: String,
    pub total_files: usize,
    pub total_added: usize,
    pub total_removed: usize,
    pub files: Vec<WorkspaceDiffFile>,
}

pub fn get_workspace_diff(cwd: &str) -> WorkspaceDiffResult {
    let cwd_trimmed = cwd.trim();
    let root = Path::new(cwd_trimmed);
    if cwd_trimmed.is_empty() || !root.is_absolute() || !root.is_dir() || !is_git_repo(cwd_trimmed) {
        return WorkspaceDiffResult {
            cwd: cwd_trimmed.to_string(),
            is_git: false,
            branch: String::new(),
            total_files: 0,
            total_added: 0,
            total_removed: 0,
            files: Vec::new(),
        };
    }

    let branch = run_git(cwd_trimmed, &["rev-parse", "--abbrev-ref", "HEAD"])
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "unborn".into());
    let has_head = run_git(cwd_trimmed, &["rev-parse", "--verify", "HEAD"]).is_ok();
    let porcelain = run_git(cwd_trimmed, &["status", "--porcelain=v1", "-uall", "-z"])
        .unwrap_or_default();
    let status_entries: Vec<PorcelainEntry> = parse_porcelain_z(&porcelain)
        .into_iter()
        .take(50)
        .collect();

    let diff_text = if status_entries.iter().any(|e| !e.untracked) {
        if has_head {
            run_git(cwd_trimmed, &["diff", "HEAD", "--no-color", "--unified=3"]).unwrap_or_default()
        } else {
            run_git(
                cwd_trimmed,
                &["diff", "--cached", "--no-color", "--unified=3"],
            )
            .unwrap_or_default()
        }
    } else {
        String::new()
    };
    let patch_map = split_unified_diff_by_file(&diff_text);

    let mut files = Vec::with_capacity(status_entries.len());
    let mut total_added = 0;
    let mut total_removed = 0;

    for entry in status_entries {
        let (mut patch, added, removed) = if entry.untracked {
            let (p, a) = synthesize_untracked_patch(cwd_trimmed, &entry.path);
            (p, a, 0)
        } else {
            let p = patch_map.get(&entry.path).cloned().unwrap_or_else(|| {
                run_git(
                    cwd_trimmed,
                    &["diff", "--no-color", "--unified=3", "--", &entry.path],
                )
                .unwrap_or_default()
            });
            let (a, r) = count_patch_stats(&p);
            (p, a, r)
        };

        if patch.len() > 60_000 {
            let cut: String = patch.chars().take(60_000).collect();
            patch = format!("{cut}\n... [Diff 过长已截断]");
        }
        total_added += added;
        total_removed += removed;
        files.push(WorkspaceDiffFile {
            path: entry.path,
            orig_path: entry.orig_path,
            status: entry.status,
            untracked: entry.untracked,
            added,
            removed,
            patch,
        });
    }

    WorkspaceDiffResult {
        cwd: cwd_trimmed.to_string(),
        is_git: true,
        branch,
        total_files: files.len(),
        total_added,
        total_removed,
        files,
    }
}

pub fn revert_workspace_file(cwd: &str, rel_path: &str) -> Result<WorkspaceDiffResult, WorkspaceError> {
    let (abs, rel) = assert_inside_workspace(cwd, rel_path)?;
    if !is_git_repo(cwd) {
        return Err(WorkspaceError::Message("当前目录不是 Git 仓库".into()));
    }
    let porcelain = run_git(cwd, &["status", "--porcelain=v1", "-uall", "-z", "--", &rel])?;
    let entries = parse_porcelain_z(&porcelain);
    let target = entries
        .into_iter()
        .find(|e| e.path == rel)
        .ok_or_else(|| WorkspaceError::Message(format!("文件没有未提交变更：{rel}")))?;

    if target.untracked {
        fs::remove_file(abs)?;
    } else {
        let has_head = run_git(cwd, &["rev-parse", "--verify", "HEAD"]).is_ok();
        if has_head {
            run_git(cwd, &["checkout", "HEAD", "--", &rel])?;
        } else {
            run_git(cwd, &["rm", "-f", "--cached", "--", &rel])?;
        }
    }
    Ok(get_workspace_diff(cwd))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn list_search_and_preview_workspace_files() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("src");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("alpha.rs"), "pub fn hello_epoch() -> i32 { 42 }\n").unwrap();
        fs::write(dir.path().join("README.md"), "# Dev Epoch\nRust Core\n").unwrap();
        let ignored = dir.path().join("node_modules");
        fs::create_dir_all(&ignored).unwrap();
        fs::write(ignored.join("skip.js"), "hello_epoch").unwrap();

        let cwd = dir.path().to_string_lossy().to_string();
        let listed = list_workspace_files(&cwd, "alpha", 10);
        assert_eq!(listed.files.len(), 1);
        assert_eq!(listed.files[0].path, "src/alpha.rs");
        assert_eq!(listed.total, 2);

        let search = search_workspace_text(&cwd, "hello_epoch", "", 20);
        assert!(search.contains("src/alpha.rs:1:"));
        assert!(!search.contains("node_modules"));

        let md_prev = preview_local_path("README.md", &cwd).unwrap();
        assert_eq!(md_prev.kind, "markdown");
        assert!(md_prev.text.unwrap().contains("Rust Core"));

        // Path traversal guard
        assert!(assert_inside_workspace(&cwd, "../escape.txt").is_err());

        // Reveal/open path normalization strips verbatim prefix and normalizes slashes
        assert_eq!(strip_windows_verbatim_prefix(r"\\?\D:\IDEAProjects\a.xlsx"), r"D:\IDEAProjects\a.xlsx");
        assert_eq!(strip_windows_verbatim_prefix(r"\\?\UNC\server\share\a.xlsx"), r"\\server\share\a.xlsx");
        let norm = normalize_os_path_str("README.md", &cwd).unwrap();
        assert!(norm.ends_with("README.md"));
        #[cfg(windows)]
        assert!(!norm.contains('/'));
    }
}
