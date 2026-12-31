mod routes_assembly;
mod routes_phase2;
mod routes_runtime;
mod routes_workbench;
pub mod ws_proxy;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::{DefaultBodyLimit, Query, State, WebSocketUpgrade};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use rand::RngCore;
use serde::Deserialize;
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::{oneshot, watch, Mutex};
use tokio::task::AbortHandle;

use epoch_core::secrets::SecretsStore;
use epoch_core::store::SqliteStore;
use epoch_core::transcript::scan_local_transcript_sessions;
use epoch_core::workspace_tools::{
    get_workspace_diff, list_workspace_files, open_local_path, preview_local_path,
    reveal_local_path, revert_workspace_file,
};
use epoch_orch::{ActiveRunRegistry, WorkspaceWriteLocks};
use epoch_providers::events::ProviderEventBus;
use epoch_providers::runtime::EpochRuntime;

const FAVICON_SVG: &str = include_str!("../../../../assets/icon.svg");

#[derive(Clone)]
pub struct GatewayConfig {
    pub port: u16,
    pub html: String,
    pub data_dir: PathBuf,
    pub token: Option<String>,
    pub demo_mode: bool,
}

pub(crate) struct LiveDelegation {
    pub abort_handle: AbortHandle,
    pub child_session_id: String,
    pub caller_id: String,
    pub agent_id: String,
    pub cwd: String,
    pub rx: watch::Receiver<Option<serde_json::Value>>,
    pub tx: watch::Sender<Option<serde_json::Value>>,
}

#[derive(Clone)]
pub(crate) struct AppState {
    pub token: String,
    pub html: String,
    pub store: SqliteStore,
    pub secrets: SecretsStore,
    pub write_locks: WorkspaceWriteLocks,
    pub active_runs: ActiveRunRegistry,
    pub delegation_runs: Arc<Mutex<HashMap<String, LiveDelegation>>>,
    pub specialist_sessions: Arc<Mutex<HashMap<String, String>>>,
    pub event_bus: ProviderEventBus,
    pub runtime: EpochRuntime,
    pub demo_mode: bool,
}

pub struct RunningGateway {
    pub port: u16,
    pub url: String,
    pub token: String,
    runtime: EpochRuntime,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl RunningGateway {
    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        self.runtime.shutdown().await;
    }
}

impl Drop for RunningGateway {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn is_valid_local_origin(headers: &HeaderMap) -> bool {
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let host_ok = host
        .strip_prefix("127.0.0.1:")
        .or_else(|| host.strip_prefix("localhost:"))
        .map(|port| !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or(false);
    if !host_ok {
        return false;
    }
    if let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) {
        if origin != format!("http://{host}") {
            return false;
        }
    }
    true
}

pub(crate) fn check_api_auth(headers: &HeaderMap, expected_token: &str) -> Result<(), Response> {
    if !is_valid_local_origin(headers) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "仅接受本机同源访问" })),
        )
            .into_response());
    }
    let got = headers
        .get("x-epoch-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if got != expected_token {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "访问令牌无效" })),
        )
            .into_response());
    }
    Ok(())
}

async fn handle_index(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if !is_valid_local_origin(&headers) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "仅接受本机同源访问" })),
        )
            .into_response();
    }
    let meta_needle = r#"content="__EPOCH_WORKBENCH_TOKEN__""#;
    let rendered = if state.html.contains(meta_needle) {
        state
            .html
            .replacen(meta_needle, &format!(r#"content="{}""#, state.token), 1)
    } else {
        state
            .html
            .replacen("__EPOCH_WORKBENCH_TOKEN__", &state.token, 1)
    };
    let mut resp = Html(rendered).into_response();
    resp.headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    resp
}

async fn handle_health() -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "version": "1.0.0",
        "runtime": "pure-rust-monolith",
        "nodeWorker": false
    }))
}

async fn handle_favicon() -> Response {
    (
        StatusCode::OK,
        [("content-type", "image/svg+xml; charset=utf-8")],
        FAVICON_SVG,
    )
        .into_response()
}

async fn handle_rust_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let sqlite = state.store.stats().ok();
    Json(json!({
        "ok": true,
        "runtime": "pure-rust-tauri-v2",
        "phase": "phase-2c-zero-node-monolith",
        "nodeWorker": false,
        "demoMode": state.demo_mode,
        "sqlite": sqlite
    }))
    .into_response()
}

#[derive(Deserialize)]
struct WorkspaceFilesQuery {
    cwd: Option<String>,
    q: Option<String>,
    limit: Option<usize>,
}

async fn handle_workspace_files(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<WorkspaceFilesQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let cwd = params.cwd.unwrap_or_default();
    let q = params.q.unwrap_or_default();
    let limit = params.limit.unwrap_or(30);
    match tokio::task::spawn_blocking(move || list_workspace_files(&cwd, &q, limit)).await {
        Ok(res) => Json(res).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct FilePreviewQuery {
    path: Option<String>,
    cwd: Option<String>,
}

#[derive(Deserialize)]
struct WorkspacePathBody {
    path: Option<String>,
    cwd: Option<String>,
}

async fn handle_workspace_open(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<WorkspacePathBody>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let path = body.path.unwrap_or_default();
    let cwd = body.cwd.unwrap_or_default();
    match tokio::task::spawn_blocking(move || open_local_path(&path, &cwd)).await {
        Ok(Ok(p)) => Json(json!({ "ok": true, "path": p })).into_response(),
        Ok(Err(e)) => (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": e.to_string() }))).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_workspace_reveal(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<WorkspacePathBody>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let path = body.path.unwrap_or_default();
    let cwd = body.cwd.unwrap_or_default();
    match tokio::task::spawn_blocking(move || reveal_local_path(&path, &cwd)).await {
        Ok(Ok(p)) => Json(json!({ "ok": true, "path": p })).into_response(),
        Ok(Err(e)) => (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": e.to_string() }))).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_file_preview(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<FilePreviewQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let path = params.path.unwrap_or_default();
    let cwd = params.cwd.unwrap_or_default();
    match tokio::task::spawn_blocking(move || preview_local_path(&path, &cwd)).await {
        Ok(Ok(res)) => Json(res).into_response(),
        Ok(Err(e)) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct DiffQuery {
    cwd: Option<String>,
}

async fn handle_workspace_diff(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<DiffQuery>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let cwd = params.cwd.unwrap_or_default();
    match tokio::task::spawn_blocking(move || get_workspace_diff(&cwd)).await {
        Ok(res) => Json(res).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct RevertBody {
    cwd: Option<String>,
    path: Option<String>,
}

async fn handle_workspace_diff_revert(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<RevertBody>,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    let cwd = body.cwd.unwrap_or_default();
    let path = body.path.unwrap_or_default();
    match tokio::task::spawn_blocking(move || revert_workspace_file(&cwd, &path)).await {
        Ok(Ok(res)) => Json(res).into_response(),
        Ok(Err(e)) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_transcript_scan(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = check_api_auth(&headers, &state.token) {
        return resp;
    }
    match tokio::task::spawn_blocking(|| scan_local_transcript_sessions(None)).await {
        Ok(sessions) => Json(json!({ "sessions": sessions })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_ws(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    if !is_valid_local_origin(&headers)
        || query.get("token").map(|s| s.as_str()) != Some(state.token.as_str())
    {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    }
    let bus = state.event_bus.clone();
    let rt = state.runtime.clone();
    ws.on_upgrade(move |socket| ws_proxy::serve_native_ws(socket, bus, rt))
}

pub async fn start_gateway(config: GatewayConfig) -> Result<RunningGateway, String> {
    let token = config.token.unwrap_or_else(generate_token);
    let store = SqliteStore::open(&config.data_dir)
        .map_err(|e| format!("初始化 SQLite WAL 存储失败: {e}"))?;
    let secrets = SecretsStore::new(&config.data_dir);
    let event_bus = ProviderEventBus::default();
    let runtime = EpochRuntime::new(
        config.data_dir.clone(),
        store.clone(),
        secrets.clone(),
        event_bus.clone(),
        config.demo_mode,
    );

    let app_state = Arc::new(AppState {
        token: token.clone(),
        html: config.html,
        store,
        secrets,
        write_locks: WorkspaceWriteLocks::new(),
        active_runs: ActiveRunRegistry::new(),
        delegation_runs: Arc::new(Mutex::new(HashMap::new())),
        specialist_sessions: Arc::new(Mutex::new(HashMap::new())),
        event_bus,
        runtime: runtime.clone(),
        demo_mode: config.demo_mode,
    });

    let _ = routes_runtime::reconcile_stale_delegations(&app_state).await;

    let app = build_router(app_state);

    let addr = SocketAddr::from(([127, 0, 0, 1], config.port));
    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| format!("监听 {addr} 失败: {e}"))?;
    let bound_port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let url = format!("http://127.0.0.1:{bound_port}");

    // Register local bridge URL for `epoch-mcp.exe` and kick off non-blocking ACP warmup
    runtime.set_bridge_endpoint(url.clone(), token.clone()).await;
    runtime.spawn_warm_start();

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = shutdown_rx.await;
            })
            .await;
    });

    Ok(RunningGateway {
        port: bound_port,
        url,
        token,
        runtime,
        shutdown_tx: Some(shutdown_tx),
    })
}

fn build_router(app_state: Arc<AppState>) -> Router {
    Router::new()
        .route("/", get(handle_index))
        .route("/health", get(handle_health))
        .route("/favicon.ico", get(handle_favicon))
        .route("/favicon.svg", get(handle_favicon))
        .route("/ws", get(handle_ws))
        .route("/api/rust/status", get(handle_rust_status))
        // Workspace & Transcript
        .route("/api/workspace/files", get(handle_workspace_files))
        .route("/api/workspace/file-preview", get(handle_file_preview))
        .route("/api/workspace/open", post(handle_workspace_open))
        .route("/api/workspace/reveal", post(handle_workspace_reveal))
        .route("/api/workspace/diff", get(handle_workspace_diff))
        .route("/api/workspace/diff/revert", post(handle_workspace_diff_revert))
        .route("/api/workspace/repos", get(routes_runtime::handle_workspace_repos_get).post(routes_runtime::handle_workspace_repos_post))
        .route("/api/transcript/scan", get(handle_transcript_scan))
        // State, Engines, Quota, Conversation
        .route("/api/state", get(routes_runtime::handle_get_state))
        .route("/api/engines", get(routes_runtime::handle_get_engines))
        .route("/api/engines/reconnect", post(routes_runtime::handle_engines_reconnect))
        .route("/api/projects", get(routes_runtime::handle_get_projects))
        .route("/api/statuses", get(routes_runtime::handle_get_statuses))
        .route("/api/quota", get(routes_runtime::handle_get_quota))
        .route("/api/conversation", get(routes_runtime::handle_get_conversation))
        // Rules & Prompts
        .route("/api/rules", get(routes_phase2::handle_get_rules))
        .route("/api/rules/project", get(routes_phase2::handle_get_rules_project))
        .route("/api/rule", post(routes_phase2::handle_save_rule))
        .route("/api/rule/delete", post(routes_phase2::handle_delete_rule))
        .route("/api/rules/presets", post(routes_phase2::handle_import_rule_presets))
        .route("/api/rules/project", post(routes_phase2::handle_set_project_rules))
        .route("/api/rules/sync", post(routes_phase2::handle_sync_rules_now))
        // Providers & External MCP
        .route("/api/delegations", get(routes_phase2::handle_get_delegations))
        .route("/api/shared-context", get(routes_runtime::handle_get_shared_context))
        .route("/api/provider", post(routes_phase2::handle_save_provider))
        .route("/api/provider/delete", post(routes_phase2::handle_delete_provider))
        .route("/api/provider/test", post(routes_phase2::handle_test_provider))
        .route("/api/provider/workbuddy/login", post(routes_phase2::handle_workbuddy_login))
        .route("/api/mcp-server", post(routes_phase2::handle_save_mcp_server))
        .route("/api/mcp-server/delete", post(routes_phase2::handle_delete_mcp_server))
        .route("/api/mcp-server/test", post(routes_phase2::handle_test_mcp_server))
        .route("/api/mcp-servers/import", post(routes_phase2::handle_import_mcp_json))
        .route("/api/mcp-servers/import-codex", post(routes_phase2::handle_import_codex_mcp))
        // Orchestrator & Specialists
        .route("/api/orchestrator/meta", get(routes_runtime::handle_get_orchestrator_meta))
        .route("/api/agent", post(routes_runtime::handle_save_agent))
        .route("/api/agent/delete", post(routes_runtime::handle_delete_agent))
        .route("/api/agent/test", post(routes_runtime::handle_test_agent))
        .route("/api/agents/presets", post(routes_runtime::handle_import_agent_presets))
        .route("/api/orchestrator", post(routes_runtime::handle_save_orchestrator))
        .route("/api/orchestrator/delete", post(routes_runtime::handle_delete_orchestrator))
        .route("/api/orchestrator/clone", post(routes_runtime::handle_clone_orchestrator))
        .route("/api/orchestrator/presets", post(routes_runtime::handle_import_orchestrator_presets))
        .route("/api/orchestrator/preview", post(routes_runtime::handle_preview_orchestrator))
        .route("/api/session/orchestrator", post(routes_runtime::handle_set_session_orchestrator))
        .route("/api/session/assembly", post(routes_assembly::handle_set_session_assembly))
        .route("/api/session/assembly/save-preset", post(routes_assembly::handle_save_assembly_preset))
        // Ledger, Board & Categories
        .route("/api/project", post(routes_phase2::handle_ledger_project))
        .route("/api/version", post(routes_phase2::handle_ledger_version))
        .route("/api/task", post(routes_phase2::handle_ledger_task))
        .route("/api/task/delete", post(routes_phase2::handle_ledger_task_delete))
        .route("/api/status", post(routes_phase2::handle_ledger_status))
        .route("/api/label-color", post(routes_phase2::handle_ledger_label_color))
        .route("/api/unbind", post(routes_phase2::handle_ledger_unbind))
        .route("/api/bind", post(routes_runtime::handle_bind))
        .route("/api/fork-record", post(routes_runtime::handle_fork_record))
        .route("/api/categories", post(routes_runtime::handle_categories))
        .route("/api/settings", post(routes_runtime::handle_settings))
        .route("/api/session/pref", post(routes_phase2::handle_session_pref))
        .route("/api/operations", get(routes_phase2::handle_get_operations))
        .route("/api/merge_context", get(routes_phase2::handle_get_merge_context))
        .route("/api/import-store", post(routes_runtime::handle_import_store))
        .route("/api/import-dsh", post(routes_runtime::handle_import_store))
        // Session Lifecycle
        .route("/api/session/create", post(routes_runtime::handle_session_create))
        .route("/api/session/fork", post(routes_runtime::handle_session_fork))
        .route("/api/session/switch-hub", post(routes_runtime::handle_session_switch_hub))
        .route("/api/merge/prepare", post(routes_runtime::handle_merge_prepare))
        .route("/api/session/merge", post(routes_runtime::handle_session_merge))
        .route("/api/session/recover", post(routes_runtime::handle_session_recover))
        .route("/api/session/rename", post(routes_runtime::handle_session_rename))
        .route("/api/session/move-project", post(routes_runtime::handle_session_move_project))
        .route("/api/session/delete", post(routes_runtime::handle_session_delete))
        .route("/api/session/open", post(routes_runtime::handle_session_open))
        // Live Chat, Steering, Approvals, Questions, Model
        .route("/api/chat/send", post(routes_runtime::handle_chat_send))
        .route("/api/chat/interrupt", post(routes_runtime::handle_chat_interrupt))
        .route("/api/chat/queue/cancel", post(routes_runtime::handle_chat_queue_cancel))
        .route("/api/chat/queue/interrupt", post(routes_runtime::handle_chat_queue_interrupt))
        .route("/api/chat/approve", post(routes_runtime::handle_chat_approve))
        .route("/api/chat/answer", post(routes_runtime::handle_chat_answer))
        .route("/api/chat/model", post(routes_runtime::handle_chat_model))
        // Internal MCP Bridge & Delegation
        .route("/api/internal/ask-question", post(routes_runtime::handle_internal_ask_question))
        .route("/api/internal/list-specialists", post(routes_runtime::handle_internal_list_specialists))
        .route("/api/internal/delegate-task", post(routes_runtime::handle_internal_delegate_task))
        .route("/api/internal/wait-delegation", post(routes_runtime::handle_internal_wait_delegation))
        .route("/api/internal/acceptance-checklist", post(routes_runtime::handle_internal_acceptance_checklist))
        // Workbench Self-Management MCP Bridge & Audit Undo
        .route("/api/wb/operations", get(routes_workbench::handle_wb_get_operations_public))
        .route("/api/wb/undo", post(routes_workbench::handle_wb_undo_public))
        .route("/api/internal/wb/list-sessions", post(routes_workbench::handle_wb_list_sessions))
        .route("/api/internal/wb/get-session", post(routes_workbench::handle_wb_get_session))
        .route("/api/internal/wb/list-meta", post(routes_workbench::handle_wb_list_meta))
        .route("/api/internal/wb/update-session-meta", post(routes_workbench::handle_wb_update_session_meta))
        .route("/api/internal/wb/organize-batch", post(routes_workbench::handle_wb_organize_batch))
        .route("/api/internal/wb/manage-category", post(routes_workbench::handle_wb_manage_category))
        .route("/api/internal/wb/move-session-project", post(routes_workbench::handle_wb_move_session_project))
        .route("/api/internal/wb/bind-session", post(routes_workbench::handle_wb_bind_session))
        .route("/api/internal/wb/delete-session", post(routes_workbench::handle_wb_delete_session))
        .route("/api/internal/wb/list-rules", post(routes_workbench::handle_wb_list_rules))
        .route("/api/internal/wb/upsert-rule", post(routes_workbench::handle_wb_upsert_rule))
        .route("/api/internal/wb/set-project-rules", post(routes_workbench::handle_wb_set_project_rules))
        .route("/api/internal/wb/sync-rules", post(routes_workbench::handle_wb_sync_rules))
        .route("/api/internal/wb/delete-rule", post(routes_workbench::handle_wb_delete_rule))
        .route("/api/internal/wb/list-orchestration", post(routes_workbench::handle_wb_list_orchestration))
        .route("/api/internal/wb/upsert-agent", post(routes_workbench::handle_wb_upsert_agent))
        .route("/api/internal/wb/upsert-orchestrator", post(routes_workbench::handle_wb_upsert_orchestrator))
        .route("/api/internal/wb/clone-orchestrator", post(routes_workbench::handle_wb_clone_orchestrator))
        .route("/api/internal/wb/apply-assembly", post(routes_workbench::handle_wb_apply_assembly))
        .route("/api/internal/wb/save-assembly-preset", post(routes_workbench::handle_wb_save_assembly_preset))
        .route("/api/internal/wb/delete-agent", post(routes_workbench::handle_wb_delete_agent))
        .route("/api/internal/wb/delete-orchestrator", post(routes_workbench::handle_wb_delete_orchestrator))
        .route("/api/internal/wb/list-operations", post(routes_workbench::handle_wb_list_operations))
        .route("/api/internal/wb/undo", post(routes_workbench::handle_wb_undo_internal))
        .route("/api/acceptance-checklist", post(routes_runtime::handle_set_acceptance_checklist))
        .route("/api/delegation/cancel", post(routes_runtime::handle_cancel_delegation))
        .route("/api/delegation/worktree/diff", get(routes_runtime::handle_worktree_diff))
        .route("/api/delegation/worktree/apply", post(routes_runtime::handle_worktree_apply))
        .route("/api/delegation/worktree/discard", post(routes_runtime::handle_worktree_discard))
        .layer(DefaultBodyLimit::max(18 * 1024 * 1024))
        .with_state(app_state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use axum::http::Request;
    use serde_json::Value;
    use tempfile::tempdir;
    use tower::ServiceExt;

    fn make_test_app(data_dir: &std::path::Path, token: &str) -> Router {
        let store = SqliteStore::open(data_dir).unwrap();
        let secrets = SecretsStore::new(data_dir);
        let event_bus = ProviderEventBus::default();
        let runtime = EpochRuntime::new(
            data_dir.to_path_buf(),
            store.clone(),
            secrets.clone(),
            event_bus.clone(),
            true,
        );
        let state = Arc::new(AppState {
            token: token.into(),
            html: r#"<html><head><meta name="epoch-token" content="__EPOCH_WORKBENCH_TOKEN__"></head><script>if(t==='__EPOCH_WORKBENCH_TOKEN__')throw 1;</script></html>"#.into(),
            store,
            secrets,
            write_locks: WorkspaceWriteLocks::new(),
            active_runs: ActiveRunRegistry::new(),
            delegation_runs: Arc::new(Mutex::new(HashMap::new())),
            specialist_sessions: Arc::new(Mutex::new(HashMap::new())),
            event_bus,
            runtime,
            demo_mode: true,
        });
        build_router(state)
    }

    #[tokio::test]
    async fn pure_rust_monolith_serves_full_lifecycle_without_node_worker() {
        let dir = tempdir().unwrap();
        std::fs::write(dir.path().join("sample.txt"), "hello pure rust").unwrap();
        let app = make_test_app(&dir.path().join("data"), "pure-tok");

        // 1. Health reports pure-rust-monolith & nodeWorker: false
        let resp = app
            .clone()
            .oneshot(Request::builder().uri("/health").header("host", "127.0.0.1:4190").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let h: Value = serde_json::from_slice(&to_bytes(resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(h["nodeWorker"], false);
        assert_eq!(h["runtime"], "pure-rust-monolith");

        // 2. GET /api/state works natively in Rust
        let st_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/state")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "pure-tok")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(st_resp.status(), StatusCode::OK);
        let st_json: Value = serde_json::from_slice(&to_bytes(st_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(st_json["capabilities"]["runtime"], "pure-rust");

        // 3. POST /api/session/create -> GET /api/conversation -> POST /api/session/rename -> POST /api/session/delete
        let create_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/session/create")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "pure-tok")
                    .header("content-type", "application/json")
                    .body(Body::from(json!({ "engine": "agy", "project": dir.path().to_string_lossy(), "name": "Rust Session" }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(create_resp.status(), StatusCode::OK);
        let created: Value = serde_json::from_slice(&to_bytes(create_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        let cid = created["childId"].as_str().unwrap().to_string();

        let conv_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/conversation?id={cid}"))
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "pure-tok")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(conv_resp.status(), StatusCode::OK);
        let conv: Value = serde_json::from_slice(&to_bytes(conv_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(conv["title"], "Rust Session");

        // 4. GET /api/orchestrator/meta & POST /api/agent & POST /api/orchestrator
        let meta_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/orchestrator/meta")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "pure-tok")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(meta_resp.status(), StatusCode::OK);
        let meta: Value = serde_json::from_slice(&to_bytes(meta_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert!(meta["providerTemplates"].as_array().unwrap().len() >= 4);

        // 5. Index injects meta token ONLY and leaves JS literal intact
        let idx_resp = app
            .oneshot(Request::builder().uri("/").header("host", "127.0.0.1:4190").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let html_str = String::from_utf8_lossy(&to_bytes(idx_resp.into_body(), usize::MAX).await.unwrap()).to_string();
        assert!(html_str.contains(r#"content="pure-tok""#));
        assert!(html_str.contains("if(t==='__EPOCH_WORKBENCH_TOKEN__')"));
    }

    #[tokio::test]
    async fn session_assembly_hotplug_gate_and_save_preset_work() {
        let dir = tempdir().unwrap();
        let app = make_test_app(&dir.path().join("data"), "asm-tok");

        // 1. Seed two specialists (one readonly, one write)
        for (name, cap) in [("架构调研", "readonly"), ("编码工位", "write")] {
            let r = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/api/agent")
                        .header("host", "127.0.0.1:4190")
                        .header("x-epoch-token", "asm-tok")
                        .header("content-type", "application/json")
                        .body(Body::from(
                            json!({
                                "name": name,
                                "engine": "agy",
                                "capability": cap,
                                "model": "gemini-4-neon"
                            })
                            .to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(r.status(), StatusCode::OK);
        }

        let st_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/state")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "asm-tok")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let st: Value = serde_json::from_slice(&to_bytes(st_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        let agents = st["store"]["agents"].as_object().unwrap();
        let ro_id = agents
            .values()
            .find(|a| a["capability"] == "readonly")
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        let wr_id = agents
            .values()
            .find(|a| a["capability"] == "write")
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // 2. Create a plain solo session (mode == "off")
        let create_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/session/create")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "asm-tok")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({ "engine": "agy", "project": dir.path().to_string_lossy(), "name": "PlugPlay" }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(create_resp.status(), StatusCode::OK);
        let created: Value = serde_json::from_slice(&to_bytes(create_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        let sid = created["childId"].as_str().unwrap().to_string();

        // 3. Hot-plug custom assembly with ONLY `ro_id` + per-session override
        let asm_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/session/assembly")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "asm-tok")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "sessionId": sid,
                            "assembly": {
                                "mode": "custom",
                                "specialistIds": [ro_id],
                                "overrides": {
                                    ro_id.clone(): { "reasoningEffort": "high", "timeoutSec": 420 }
                                }
                            }
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(asm_resp.status(), StatusCode::OK);
        let asm_json: Value = serde_json::from_slice(&to_bytes(asm_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(asm_json["orchestratorEnabled"], true);
        assert_eq!(asm_json["assembly"]["mode"], "custom");
        assert_eq!(asm_json["effectiveSpecialists"].as_array().unwrap().len(), 1);
        assert_eq!(asm_json["effectiveSpecialists"][0]["reasoningEffort"], "high");
        assert_eq!(asm_json["effectiveSpecialists"][0]["timeoutSec"], 420);

        // 4. Hard gate rejects unmounted specialist (`wr_id`)
        let gate_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/internal/delegate-task")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "asm-tok")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "callerSessionId": sid,
                            "agentId": wr_id,
                            "task": "modify code"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(gate_resp.status(), StatusCode::BAD_REQUEST);

        // 5. Save current custom assembly as global orchestrator preset & auto-bind
        let save_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/session/assembly/save-preset")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "asm-tok")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "sessionId": sid,
                            "name": "我的自装调研流",
                            "switchToPreset": true
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(save_resp.status(), StatusCode::OK);
        let saved: Value = serde_json::from_slice(&to_bytes(save_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        let new_orch_id = saved["orchestrator"]["id"].as_str().unwrap().to_string();
        assert!(!new_orch_id.is_empty());

        let conv_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/conversation?id={sid}"))
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "asm-tok")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let conv: Value = serde_json::from_slice(&to_bytes(conv_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(conv["assembly"]["mode"], "preset");
        assert_eq!(conv["assembly"]["presetId"], new_orch_id);

        // 6. Unload specialists (mode == "off") -> hard gate blocks even previously mounted `ro_id`
        let off_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/session/assembly")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "asm-tok")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({ "sessionId": sid, "assembly": { "mode": "off" } }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(off_resp.status(), StatusCode::OK);
        let off_json: Value = serde_json::from_slice(&to_bytes(off_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(off_json["orchestratorEnabled"], false);
        assert_eq!(off_json["effectiveSpecialists"].as_array().unwrap().len(), 0);

        let gate_off = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/internal/delegate-task")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "asm-tok")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "callerSessionId": sid,
                            "agentId": ro_id,
                            "task": "should be blocked in solo mode"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(gate_off.status(), StatusCode::BAD_REQUEST);

        // 7. Register an external MCP server and mount it directly in single-model (`off`) mode
        let mcp_add = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/mcp-server")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "asm-tok")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "name": "SLS Log",
                            "transport": "stdio",
                            "command": "node",
                            "args": ["sls.js"],
                            "env": { "SLS_KEY": "k-123" }
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(mcp_add.status(), StatusCode::OK);
        let mcp_json: Value = serde_json::from_slice(&to_bytes(mcp_add.into_body(), usize::MAX).await.unwrap()).unwrap();
        let mcp_id = mcp_json["server"]["id"].as_str().unwrap().to_string();

        let solo_mcp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/session/assembly")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "asm-tok")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "sessionId": sid,
                            "assembly": { "mode": "off", "mcpServerIds": [mcp_id] }
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(solo_mcp.status(), StatusCode::OK);
        let solo_mcp_json: Value = serde_json::from_slice(&to_bytes(solo_mcp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(solo_mcp_json["orchestratorEnabled"], false);
        assert_eq!(solo_mcp_json["effectiveMcpServerIds"], json!([mcp_id]));

        let conv_after_mcp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/conversation?id={sid}"))
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "asm-tok")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let conv_mcp: Value = serde_json::from_slice(&to_bytes(conv_after_mcp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(conv_mcp["effectiveMcpServerIds"], json!([mcp_id]));
        let has_mcp_div = conv_mcp["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["kind"] == "assembly_divider" && m["text"].as_str().unwrap_or("").contains("SLS Log"));
        assert!(has_mcp_div, "expected assembly_divider recording solo MCP mount");
    }

    #[tokio::test]
    async fn wait_delegations_supports_batch_all_and_partial_snapshot() {
        let dir = tempdir().unwrap();
        let store = SqliteStore::open(&dir.path().join("data")).unwrap();
        let secrets = SecretsStore::new(&dir.path().join("data"));
        let event_bus = ProviderEventBus::default();
        let runtime = EpochRuntime::new(
            dir.path().join("data"),
            store.clone(),
            secrets.clone(),
            event_bus.clone(),
            true,
        );
        let state = Arc::new(AppState {
            token: "batch-tok".into(),
            html: String::new(),
            store,
            secrets,
            write_locks: WorkspaceWriteLocks::new(),
            active_runs: ActiveRunRegistry::new(),
            delegation_runs: Arc::new(Mutex::new(HashMap::new())),
            specialist_sessions: Arc::new(Mutex::new(HashMap::new())),
            event_bus,
            runtime,
            demo_mode: true,
        });

        let (tx1, rx1) = tokio::sync::watch::channel::<Option<Value>>(None);
        let (tx2, rx2) = tokio::sync::watch::channel::<Option<Value>>(None);
        let h1 = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
            let _ = tx1.send(Some(json!({ "status": "completed", "runId": "r1", "summary": "dba ok" })));
        });
        let h2 = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            let _ = tx2.send(Some(json!({ "status": "completed", "runId": "r2", "summary": "sls ok" })));
        });
        {
            let mut runs = state.delegation_runs.lock().await;
            runs.insert(
                "r1".into(),
                LiveDelegation {
                    abort_handle: h1.abort_handle(),
                    child_session_id: "c1".into(),
                    caller_id: "p1".into(),
                    agent_id: "a1".into(),
                    cwd: String::new(),
                    rx: rx1,
                    tx: tokio::sync::watch::channel(None).0,
                },
            );
            runs.insert(
                "r2".into(),
                LiveDelegation {
                    abort_handle: h2.abort_handle(),
                    child_session_id: "c2".into(),
                    caller_id: "p1".into(),
                    agent_id: "a2".into(),
                    cwd: String::new(),
                    rx: rx2,
                    tx: tokio::sync::watch::channel(None).0,
                },
            );
        }
        let app = build_router(state);

        // 1. Short wait with `waitMode: "any"` / short timeout returns completed r1 while r2 is still pending
        let partial_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/internal/wait-delegation")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "batch-tok")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({ "runIds": ["r1", "r2"], "waitMode": "any", "waitTimeoutMs": 500 }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(partial_resp.status(), StatusCode::OK);
        let partial: Value = serde_json::from_slice(&to_bytes(partial_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(partial["allDone"], false);
        assert_eq!(partial["results"][0]["status"], "completed");
        assert_eq!(partial["results"][0]["summary"], "dba ok");
        assert_eq!(partial["pendingRunIds"], json!(["r2"]));

        // 2. Waiting `all` collects remaining r2 alongside already-done r1
        let all_resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/internal/wait-delegation")
                    .header("host", "127.0.0.1:4190")
                    .header("x-epoch-token", "batch-tok")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({ "runIds": ["r1", "r2"], "waitMode": "all", "waitTimeoutMs": 2000 }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(all_resp.status(), StatusCode::OK);
        let all_val: Value = serde_json::from_slice(&to_bytes(all_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(all_val["allDone"], true);
        assert_eq!(all_val["status"], "completed");
        assert_eq!(all_val["pendingRunIds"], json!([]));
        assert_eq!(all_val["results"][1]["summary"], "sls ok");
    }
}
