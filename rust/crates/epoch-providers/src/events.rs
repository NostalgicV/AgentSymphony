use serde_json::Value;
use tokio::sync::broadcast;

#[derive(Clone)]
pub struct ProviderEventBus {
    tx: broadcast::Sender<Value>,
}

impl Default for ProviderEventBus {
    fn default() -> Self {
        Self::new(8192)
    }
}

impl ProviderEventBus {
    pub fn new(capacity: usize) -> Self {
        let (tx, _) = broadcast::channel(capacity);
        Self { tx }
    }

    pub fn emit(&self, event: Value) {
        let _ = self.tx.send(event);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.tx.subscribe()
    }
}
