use std::fs;
use std::path::PathBuf;

use epoch_core::default_data_dir;
use epoch_server::{start_gateway, GatewayConfig};

fn resolve_dist_dir() -> PathBuf {
    if let Ok(env_dir) = std::env::var("DEV_EPOCH_DIST_DIR") {
        let p = PathBuf::from(env_dir);
        if p.join("workbench.html").exists() {
            return p;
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

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let demo_mode = args.iter().any(|a| a == "--demo");
    let port = args
        .windows(2)
        .find(|w| w[0] == "--port")
        .and_then(|w| w[1].parse::<u16>().ok())
        .or_else(|| {
            std::env::var("DEV_EPOCH_PORT")
                .ok()
                .and_then(|s| s.parse::<u16>().ok())
        })
        .unwrap_or(4190);

    let dist_dir = resolve_dist_dir();
    let html_path = dist_dir.join("workbench.html");
    let html = fs::read_to_string(&html_path).unwrap_or_else(|e| {
        eprintln!(
            "读取 {} 失败: {e}（请先执行 npm run build）",
            html_path.display()
        );
        std::process::exit(1);
    });

    let gw = match start_gateway(GatewayConfig {
        port,
        html,
        data_dir: default_data_dir(),
        token: std::env::var("DEV_EPOCH_SERVER_TOKEN").ok(),
        demo_mode,
    })
    .await
    {
        Ok(g) => g,
        Err(e) => {
            eprintln!("启动 Pure-Rust 服务失败: {e}");
            std::process::exit(1);
        }
    };

    println!("Dev Epoch Pure-Rust Server 已启动：{}", gw.url);
    let _ = tokio::signal::ctrl_c().await;
    gw.shutdown().await;
}
