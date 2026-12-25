use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};

use crate::events::ProviderEventBus;
use crate::quota::resolve_agy_binary;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Native Rust Antigravity CLI (`agy acp`) JSON-RPC 2.0 client.
pub struct AgyAcpClient {
    command: String,
    app_data_dir: String,
    next_id: AtomicU64,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    child: Arc<Mutex<Option<Child>>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>,
    events: ProviderEventBus,
}

impl AgyAcpClient {
    pub fn new(events: ProviderEventBus) -> Self {
        let app_data_dir =
            std::env::var("DEV_EPOCH_AGY_APP_DATA_DIR").unwrap_or_else(|_| "antigravity-cli".into());
        Self {
            command: resolve_agy_binary(),
            app_data_dir,
            next_id: AtomicU64::new(1),
            stdin: Arc::new(Mutex::new(None)),
            child: Arc::new(Mutex::new(None)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            events,
        }
    }

    pub async fn connect(&self) -> Result<Value, String> {
        {
            let guard = self.stdin.lock().await;
            if guard.is_some() {
                return Ok(json!({ "connected": true }));
            }
        }

        let mut cmd = Command::new(&self.command);
        cmd.arg("acp");
        if !self.app_data_dir.is_empty() {
            cmd.args(["--app-data-dir", &self.app_data_dir]);
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut proc_child = cmd
            .spawn()
            .map_err(|e| format!("启动 Antigravity CLI ({}) 失败: {e}", self.command))?;
        let stdin = proc_child.stdin.take().ok_or("无法打开 agy stdin")?;
        let stdout = proc_child.stdout.take().ok_or("无法打开 agy stdout")?;

        *self.stdin.lock().await = Some(stdin);
        *self.child.lock().await = Some(proc_child);

        let pending_bg = self.pending.clone();
        let events_bg = self.events.clone();
        let stdin_bg = self.stdin.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };

                if let Some(id_val) = msg.get("id").and_then(|v| v.as_u64()) {
                    if msg.get("method").is_none() {
                        let tx = pending_bg.lock().await.remove(&id_val);
                        if let Some(tx) = tx {
                            if let Some(err) = msg.get("error") {
                                let emsg = err
                                    .get("message")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("ACP error")
                                    .to_string();
                                let _ = tx.send(Err(emsg));
                            } else {
                                let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(json!({}))));
                            }
                        }
                        continue;
                    }
                }

                // Forward session/update notifications into unified ProviderEventBus
                if msg.get("method").and_then(|v| v.as_str()) == Some("session/update") {
                    if let Some(params) = msg.get("params") {
                        if let Some(ev) = map_acp_update_to_event(params) {
                            events_bg.emit(ev);
                        }
                    }
                }
            }
            // Process exited: fail all pending calls and clear stdin handle
            *stdin_bg.lock().await = None;
            let mut map = pending_bg.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err("Antigravity ACP 进程已退出".into()));
            }
        });

        self.request(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": { "name": "dev-epoch-rust", "version": "1.0.0" }
            }),
            Duration::from_secs(20),
        )
        .await
    }

    pub async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let payload = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }))
        .map_err(|e| e.to_string())?;

        {
            let mut guard = self.stdin.lock().await;
            let Some(stdin) = guard.as_mut() else {
                self.pending.lock().await.remove(&id);
                return Err("Antigravity ACP 未连接".into());
            };
            if let Err(e) = stdin.write_all(format!("{payload}\n").as_bytes()).await {
                self.pending.lock().await.remove(&id);
                return Err(format!("写入 ACP 失败: {e}"));
            }
            let _ = stdin.flush().await;
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("ACP 通道已关闭".into()),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!("ACP 请求 {method} 超时 ({}s)", timeout.as_secs()))
            }
        }
    }

    pub async fn disconnect(&self) {
        *self.stdin.lock().await = None;
        if let Some(mut c) = self.child.lock().await.take() {
            let _ = c.kill().await;
        }
    }
}

/// Pure function mapping ACP `session/update` notifications to frontend WebSocket event payloads.
pub fn map_acp_update_to_event(params: &Value) -> Option<Value> {
    let native_id = params
        .get("sessionId")
        .or_else(|| params.get("session_id"))
        .and_then(|v| v.as_str())?;
    let session_id = format!("agy:local:{native_id}");
    let update = params.get("update")?;
    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let extract_text = || -> String {
        if let Some(s) = update.get("content").and_then(|v| v.as_str()) {
            return s.to_string();
        }
        if let Some(s) = update
            .get("content")
            .and_then(|c| c.get("text"))
            .and_then(|v| v.as_str())
        {
            return s.to_string();
        }
        update
            .get("text")
            .or_else(|| update.get("delta"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };

    match kind {
        "agent_message_chunk" => {
            let text = extract_text();
            if text.is_empty() {
                return None;
            }
            Some(json!({
                "type": "chat.delta",
                "sessionId": session_id,
                "channel": "text",
                "role": "assistant",
                "text": text
            }))
        }
        "agent_thought_chunk" => {
            let text = extract_text();
            if text.is_empty() {
                return None;
            }
            Some(json!({
                "type": "chat.delta",
                "sessionId": session_id,
                "channel": "thinking",
                "role": "assistant",
                "text": text
            }))
        }
        "session_info_update" => {
            let title = update
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            Some(json!({
                "type": "chat.meta",
                "sessionId": session_id,
                "title": title
            }))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_acp_text_and_thought_chunks_accurately() {
        let ev = map_acp_update_to_event(&json!({
            "sessionId": "abc-1",
            "update": {
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "思考中" }
            }
        }))
        .unwrap();
        assert_eq!(ev["type"], "chat.delta");
        assert_eq!(ev["sessionId"], "agy:local:abc-1");
        assert_eq!(ev["channel"], "thinking");
        assert_eq!(ev["text"], "思考中");
    }
}
