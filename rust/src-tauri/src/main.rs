#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::webview::NewWindowResponse;
use tauri::{Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use url::Url;

use epoch_core::default_data_dir;
use epoch_core::workspace_tools::{open_local_path, reveal_local_path};
use epoch_server::{start_gateway, GatewayConfig, RunningGateway};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const EMBEDDED_WORKBENCH_HTML: &str =
    include_str!(concat!(env!("OUT_DIR"), "/embedded_workbench.html"));

const DESKTOP_BRIDGE_SCRIPT: &str = r#"
(function () {
  if (window.workbenchDesktop) return;
  const invoke = (cmd, args) => {
    const core = window.__TAURI__ && window.__TAURI__.core;
    if (!core || typeof core.invoke !== 'function') {
      return Promise.reject(new Error('Tauri IPC bridge unavailable'));
    }
    return core.invoke(cmd, args || {});
  };
  window.workbenchDesktop = {
    isElectron: false,
    isTauri: true,
    runtime: 'tauri-rust',
    pickDirectory: () => invoke('pick_directory'),
    openPath: (targetPath) => invoke('open_path', { targetPath: String(targetPath || '') }),
    openExternal: (url) => invoke('open_external', { url: String(url || '') }),
    showInFolder: (targetPath) => invoke('show_in_folder', { targetPath: String(targetPath || '') }),
    saveMarkdownFile: (nameOrObj, content) => {
      const payload = (nameOrObj && typeof nameOrObj === 'object')
        ? { defaultName: String(nameOrObj.defaultName || 'conversation.md'), content: String(nameOrObj.content || '') }
        : { defaultName: String(nameOrObj || 'conversation.md'), content: String(content || '') };
      return invoke('save_markdown_file', payload);
    },
    notify: (title, body) => invoke('notify_user', {
      title: String(title || 'AgentSymphony'),
      body: String(body || ''),
    }),
  };
})();
"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct WindowBounds {
    width: f64,
    height: f64,
    x: Option<i32>,
    y: Option<i32>,
}

impl Default for WindowBounds {
    fn default() -> Self {
        Self {
            width: 1400.0,
            height: 900.0,
            x: None,
            y: None,
        }
    }
}

struct ManagedGateway(Mutex<Option<RunningGateway>>);

fn bounds_file(data_dir: &Path) -> PathBuf {
    data_dir.join("window-bounds.json")
}

fn load_bounds(data_dir: &Path) -> WindowBounds {
    let Ok(raw) = fs::read_to_string(bounds_file(data_dir)) else {
        return WindowBounds::default();
    };
    let Ok(parsed) = serde_json::from_str::<WindowBounds>(&raw) else {
        return WindowBounds::default();
    };
    if parsed.width >= 800.0 && parsed.height >= 540.0 {
        parsed
    } else {
        WindowBounds::default()
    }
}

fn save_bounds(data_dir: &Path, win: &tauri::WebviewWindow) {
    if win.is_minimized().unwrap_or(false) {
        return;
    }
    let scale = win.scale_factor().unwrap_or(1.0).max(0.5);
    let Ok(size) = win.outer_size() else {
        return;
    };
    let pos = win.outer_position().ok();
    let bounds = WindowBounds {
        width: (size.width as f64 / scale).round(),
        height: (size.height as f64 / scale).round(),
        x: pos.map(|p| p.x),
        y: pos.map(|p| p.y),
    };
    let _ = fs::create_dir_all(data_dir);
    if let Ok(json_str) = serde_json::to_string(&bounds) {
        let _ = fs::write(bounds_file(data_dir), json_str);
    }
}

fn resolve_dist_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("DEV_EPOCH_DIST_DIR") {
        let p = PathBuf::from(custom);
        if p.join("workbench.html").exists() {
            return p;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().skip(1).take(6) {
            let candidate = ancestor.join("dist");
            if candidate.join("workbench.html").exists() {
                return candidate;
            }
        }
    }
    for rel in ["dist", "../dist", "../../dist"] {
        let p = PathBuf::from(rel);
        if p.join("workbench.html").exists() {
            return p;
        }
    }
    PathBuf::from("dist")
}

#[tauri::command]
async fn pick_directory() -> Option<String> {
    let picked = rfd::AsyncFileDialog::new()
        .set_title("选择工作区文件夹")
        .pick_folder()
        .await;
    picked.map(|h| h.path().to_string_lossy().to_string())
}

fn parse_allowed_external_url(raw_url: &str) -> Result<Url, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("链接为空".into());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("无效链接：{e}"))?;
    match parsed.scheme() {
        "http" | "https" | "mailto" => Ok(parsed),
        other => Err(format!("不支持的链接协议：{other}")),
    }
}

fn is_same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

fn open_external_url(raw_url: &str) -> Result<String, String> {
    let parsed = parse_allowed_external_url(raw_url)?;
    let url_str = parsed.as_str().to_string();
    #[cfg(windows)]
    {
        let mut cmd = Command::new("rundll32.exe");
        cmd.args(["url.dll,FileProtocolHandler", &url_str])
            .creation_flags(CREATE_NO_WINDOW);
        cmd.spawn().map_err(|e| format!("打开外部链接失败：{e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&url_str)
            .spawn()
            .map_err(|e| format!("打开外部链接失败：{e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(&url_str)
            .spawn()
            .map_err(|e| format!("打开外部链接失败：{e}"))?;
    }
    Ok(url_str)
}

#[tauri::command]
async fn open_path(target_path: String) -> serde_json::Value {
    match open_local_path(&target_path, "") {
        Ok(path) => json!({ "ok": true, "path": path }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
async fn open_external(url: String) -> serde_json::Value {
    match open_external_url(&url) {
        Ok(opened) => json!({ "ok": true, "url": opened }),
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

#[tauri::command]
async fn show_in_folder(target_path: String) -> serde_json::Value {
    match reveal_local_path(&target_path, "") {
        Ok(path) => json!({ "ok": true, "path": path }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

#[tauri::command]
async fn save_markdown_file(default_name: String, content: String) -> serde_json::Value {
    let clean_name = if default_name.trim().is_empty() {
        "conversation.md"
    } else {
        default_name.trim()
    };
    let picked = rfd::AsyncFileDialog::new()
        .set_title("导出对话为 Markdown")
        .set_file_name(clean_name)
        .add_filter("Markdown 文件", &["md"])
        .save_file()
        .await;
    let Some(handle) = picked else {
        return json!({ "ok": false, "canceled": true });
    };
    let path = handle.path().to_path_buf();
    match fs::write(&path, content.as_bytes()) {
        Ok(_) => json!({
            "ok": true,
            "canceled": false,
            "path": path.to_string_lossy().to_string()
        }),
        Err(e) => json!({
            "ok": false,
            "canceled": false,
            "error": e.to_string()
        }),
    }
}

#[tauri::command]
async fn notify_user(title: String, body: String) -> bool {
    #[cfg(windows)]
    {
        // Lightweight non-blocking Windows toast via WinRT PowerShell snippet (no extra heavy crate)
        let esc = |s: &str| s.replace('\'', "''").replace('\n', " ");
        let script = format!(
            "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; \
             $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); \
             $nodes = $xml.GetElementsByTagName('text'); \
             $nodes.Item(0).AppendChild($xml.CreateTextNode('{}')) > $null; \
             $nodes.Item(1).AppendChild($xml.CreateTextNode('{}')) > $null; \
             $toast = [Windows.UI.Notifications.ToastNotification]::new($xml); \
             [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('com.devepoch.antigravity-studio').Show($toast);",
            esc(&title),
            esc(&body)
        );
        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &script])
            .creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.spawn();
        true
    }
    #[cfg(not(windows))]
    {
        let _ = (title, body);
        true
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let demo_mode = args.iter().any(|a| a == "--demo");
    let smoke_test = args.iter().any(|a| a == "--smoke-test");

    let data_dir = if demo_mode {
        default_data_dir().join("demo-store")
    } else {
        default_data_dir()
    };

    let dist_dir = resolve_dist_dir();
    let html_path = dist_dir.join("workbench.html");
    let html = fs::read_to_string(&html_path)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| EMBEDDED_WORKBENCH_HTML.to_string());

    let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
    let gateway = rt
        .block_on(start_gateway(GatewayConfig {
            port: 0,
            html,
            data_dir: data_dir.clone(),
            token: None,
            demo_mode,
        }))
        .unwrap_or_else(|e| {
            eprintln!("启动 AgentSymphony Pure-Rust 引擎失败: {e}");
            std::process::exit(1);
        });

    let gateway_url = Url::parse(&gateway.url).expect("valid gateway url");
    let bounds = load_bounds(&data_dir);
    let data_dir_for_events = data_dir.clone();

    let mut builder = tauri::Builder::default();
    if !smoke_test {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }));
    }

    let app = builder
        .manage(ManagedGateway(Mutex::new(Some(gateway))))
        .invoke_handler(tauri::generate_handler![
            pick_directory,
            open_path,
            open_external,
            show_in_folder,
            save_markdown_file,
            notify_user
        ])
        .setup(move |app| {
            let nav_origin = gateway_url.clone();
            let mut win_builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::External(gateway_url.clone()))
                    .title("AgentSymphony")
                    .inner_size(bounds.width, bounds.height)
                    .min_inner_size(960.0, 620.0)
                    .additional_browser_args("--proxy-bypass-list=127.0.0.1;localhost")
                    .initialization_script(DESKTOP_BRIDGE_SCRIPT)
                    .on_navigation(move |url| {
                        if matches!(url.scheme(), "http" | "https" | "mailto")
                            && !is_same_origin(url, &nav_origin)
                        {
                            let _ = open_external_url(url.as_str());
                            return false;
                        }
                        true
                    })
                    .on_new_window(|url, _features| {
                        if matches!(url.scheme(), "http" | "https" | "mailto") {
                            let _ = open_external_url(url.as_str());
                        }
                        NewWindowResponse::Deny
                    });
            if let Some(icon) = app.default_window_icon().cloned() {
                win_builder = win_builder.icon(icon)?;
            }

            if let (Some(x), Some(y)) = (bounds.x, bounds.y) {
                win_builder = win_builder.position(x as f64, y as f64);
            } else {
                win_builder = win_builder.center();
            }

            let win = win_builder.build()?;

            // Restore exact physical size/position safeguard if needed
            let _ = (PhysicalPosition::<i32>::new, PhysicalSize::<u32>::new);

            let win_clone = win.clone();
            let dir_clone = data_dir_for_events.clone();
            win.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { .. } = event {
                    save_bounds(&dir_clone, &win_clone);
                }
            });

            if smoke_test {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(2000));
                    println!("TAURI_SMOKE_OK: {}", gateway_url);
                    handle.exit(0);
                });
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(move |app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<ManagedGateway>() {
                if let Ok(mut guard) = state.0.lock() {
                    if let Some(gw) = guard.take() {
                        rt.block_on(gw.shutdown());
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_external_urls_and_origin_check() {
        assert!(parse_allowed_external_url("https://github.com/Anyesh/wardrowbe").is_ok());
        assert!(parse_allowed_external_url("http://example.com/a?x=1&y=2#top").is_ok());
        assert!(parse_allowed_external_url("mailto:test@example.com").is_ok());
        assert!(parse_allowed_external_url("javascript:alert(1)").is_err());
        assert!(parse_allowed_external_url("file:///C:/Windows/System32").is_err());
        assert!(parse_allowed_external_url("   ").is_err());

        let gw = Url::parse("http://127.0.0.1:43210/").unwrap();
        let same = Url::parse("http://127.0.0.1:43210/api/state").unwrap();
        let diff_port = Url::parse("http://127.0.0.1:8080/").unwrap();
        let external = Url::parse("https://github.com/Anyesh/wardrowbe").unwrap();
        assert!(is_same_origin(&gw, &same));
        assert!(!is_same_origin(&gw, &diff_port));
        assert!(!is_same_origin(&gw, &external));
    }
}
