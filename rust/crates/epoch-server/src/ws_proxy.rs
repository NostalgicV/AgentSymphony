use axum::extract::ws::{Message as AxumMsg, WebSocket};
use epoch_providers::events::ProviderEventBus;
use epoch_providers::runtime::EpochRuntime;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::broadcast::error::TryRecvError;

/// Merge consecutive `chat.delta` events targeting the same assistant message/channel
/// so burst streaming sends far fewer WebSocket frames without dropping a single character.
pub fn coalesce_ws_events(events: Vec<Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::with_capacity(events.len());
    for ev in events {
        let is_delta = ev.get("type").and_then(|v| v.as_str()) == Some("chat.delta");
        if is_delta {
            if let Some(prev) = out.last_mut() {
                let same_target = prev.get("type").and_then(|v| v.as_str()) == Some("chat.delta")
                    && prev.get("sessionId") == ev.get("sessionId")
                    && prev.get("turnId") == ev.get("turnId")
                    && prev.get("itemId") == ev.get("itemId")
                    && prev.get("role") == ev.get("role")
                    && prev.get("channel") == ev.get("channel")
                    && prev.get("reasoningKind") == ev.get("reasoningKind");
                if same_target {
                    let p_txt = prev.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    let n_txt = ev.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    if !n_txt.is_empty() {
                        prev["text"] = json!(format!("{p_txt}{n_txt}"));
                    }
                    if let Some(at) = ev.get("at").cloned() {
                        prev["at"] = at;
                    }
                    continue;
                }
            }
        }
        out.push(ev);
    }
    out
}

/// Pure-Rust native WebSocket hub (zero Node proxy!).
pub async fn serve_native_ws(
    client_ws: WebSocket,
    event_bus: ProviderEventBus,
    runtime: EpochRuntime,
) {
    let mut bus_rx = event_bus.subscribe();
    let (mut client_tx, mut client_rx) = client_ws.split();

    let hello = json!({
        "type": "hello",
        "runtime": "pure-rust",
        "pendingApprovals": runtime.pending_approvals_snapshot().await,
        "pendingQuestions": runtime.pending_questions_snapshot().await
    });
    let _ = client_tx
        .send(AxumMsg::Text(hello.to_string().into()))
        .await;

    loop {
        tokio::select! {
            maybe_in = client_rx.next() => {
                match maybe_in {
                    Some(Ok(AxumMsg::Close(_))) | None => break,
                    Some(Ok(AxumMsg::Ping(p))) => {
                        let _ = client_tx.send(AxumMsg::Pong(p)).await;
                    }
                    _ => {}
                }
            }
            ev_res = bus_rx.recv() => {
                match ev_res {
                    Ok(first) => {
                        let mut batch = vec![first];
                        let mut lagged: Option<u64> = None;
                        while batch.len() < 128 {
                            match bus_rx.try_recv() {
                                Ok(ev) => batch.push(ev),
                                Err(TryRecvError::Lagged(n)) => {
                                    lagged = Some(lagged.unwrap_or(0) + n);
                                    break;
                                }
                                Err(TryRecvError::Empty) | Err(TryRecvError::Closed) => break,
                            }
                        }
                        let mut send_err = false;
                        for ev in coalesce_ws_events(batch) {
                            if client_tx.feed(AxumMsg::Text(ev.to_string().into())).await.is_err() {
                                send_err = true;
                                break;
                            }
                        }
                        if !send_err {
                            if let Some(skipped) = lagged {
                                let warn = json!({ "type": "ws.lagged", "skipped": skipped });
                                if client_tx.feed(AxumMsg::Text(warn.to_string().into())).await.is_err() {
                                    send_err = true;
                                }
                            }
                        }
                        if send_err || client_tx.flush().await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        let warn = json!({ "type": "ws.lagged", "skipped": skipped });
                        if client_tx.send(AxumMsg::Text(warn.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesces_consecutive_chat_deltas_without_reordering_other_events() {
        let out = coalesce_ws_events(vec![
            json!({ "type": "chat.delta", "sessionId": "s1", "turnId": "t1", "itemId": "i1", "role": "assistant", "channel": "text", "text": "Hello " }),
            json!({ "type": "chat.delta", "sessionId": "s1", "turnId": "t1", "itemId": "i1", "role": "assistant", "channel": "text", "text": "world!" }),
            json!({ "type": "chat.tool_call", "sessionId": "s1", "turnId": "t1", "toolCall": { "callId": "c1" } }),
            json!({ "type": "chat.delta", "sessionId": "s1", "turnId": "t1", "itemId": "i1", "role": "assistant", "channel": "text", "text": " After" }),
        ]);
        assert_eq!(out.len(), 3);
        assert_eq!(out[0]["text"], "Hello world!");
        assert_eq!(out[1]["type"], "chat.tool_call");
        assert_eq!(out[2]["text"], " After");
    }
}
