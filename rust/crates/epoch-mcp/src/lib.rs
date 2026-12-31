pub mod aliyun;
pub mod merge;
pub mod workbench;

use std::future::Future;
use std::pin::Pin;

use serde_json::{json, Value};
use tokio::io::{self, AsyncBufReadExt, AsyncWriteExt, BufReader};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait McpHandler: Send + Sync {
    fn server_info(&self) -> Value;
    fn list_tools(&self) -> Vec<Value>;
    fn call_tool<'a>(&'a self, name: &'a str, args: Value) -> BoxFuture<'a, Value>;
}

/// Minimal, spec-compliant MCP JSON-RPC 2.0 Stdio transport loop.
pub async fn run_stdio_server<H: McpHandler>(handler: H) -> io::Result<()> {
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    let mut lines = BufReader::new(stdin).lines();

    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        let id = req.get("id").cloned();
        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let params = req.get("params").cloned().unwrap_or(json!({}));

        // JSON-RPC notification (no id): do not emit response
        if id.is_none() {
            continue;
        }
        let id_val = id.unwrap();

        let response = match method {
            "initialize" => {
                let protocol_version = params
                    .get("protocolVersion")
                    .and_then(|v| v.as_str())
                    .unwrap_or("2024-11-05");
                json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": {
                        "protocolVersion": protocol_version,
                        "capabilities": { "tools": {} },
                        "serverInfo": handler.server_info()
                    }
                })
            }
            "ping" => json!({ "jsonrpc": "2.0", "id": id_val, "result": {} }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": { "tools": handler.list_tools() }
            }),
            "tools/call" => {
                let tool_name = params
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let tool_args = params.get("arguments").cloned().unwrap_or(json!({}));
                let result = handler.call_tool(tool_name, tool_args).await;
                json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": result
                })
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "error": {
                    "code": -32601,
                    "message": format!("Method not found: {method}")
                }
            }),
        };

        let mut encoded = serde_json::to_string(&response).unwrap_or_default();
        encoded.push('\n');
        stdout.write_all(encoded.as_bytes()).await?;
        stdout.flush().await?;
    }
    Ok(())
}
