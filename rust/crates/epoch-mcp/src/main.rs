use epoch_mcp::aliyun::{AliyunEnv, AliyunWorkbenchMcp};
use epoch_mcp::merge::MergeMcpServer;
use epoch_mcp::run_stdio_server;
use epoch_mcp::workbench::WorkbenchMcpServer;

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mode = args.first().map(|s| s.as_str()).unwrap_or("merge");

    match mode {
        "aliyun" => {
            let env_str = args
                .windows(2)
                .find(|w| w[0] == "--env")
                .map(|w| w[1].clone())
                .or_else(|| std::env::var("ALIYUN_WORKBENCH_ENV").ok())
                .unwrap_or_else(|| "prod".into());
            let env = match AliyunEnv::parse(&env_str) {
                Ok(e) => e,
                Err(msg) => {
                    eprintln!("{msg}");
                    std::process::exit(1);
                }
            };
            let handler = AliyunWorkbenchMcp::new(env, "");
            if let Err(e) = run_stdio_server(handler).await {
                eprintln!("epoch-mcp aliyun error: {e}");
                std::process::exit(1);
            }
        }
        "workbench" => {
            let handler = WorkbenchMcpServer::from_env();
            if let Err(e) = run_stdio_server(handler).await {
                eprintln!("epoch-mcp workbench error: {e}");
                std::process::exit(1);
            }
        }
        "merge" | _ => {
            let handler = MergeMcpServer::from_env();
            if let Err(e) = run_stdio_server(handler).await {
                eprintln!("epoch-mcp merge error: {e}");
                std::process::exit(1);
            }
        }
    }
}
