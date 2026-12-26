use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=../../dist/workbench.html");

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let embedded_dest = out_dir.join("embedded_workbench.html");
    let dist_html = PathBuf::from("../../dist/workbench.html");

    if dist_html.is_file() {
        let content = fs::read(&dist_html).expect("read ../../dist/workbench.html");
        fs::write(&embedded_dest, content).expect("write embedded_workbench.html");
    } else {
        fs::write(
            &embedded_dest,
            "<!doctype html><html><body><h2>AgentSymphony UI not built yet</h2><p>Please run <code>npm run build</code> before packaging.</p></body></html>",
        )
        .expect("write placeholder embedded_workbench.html");
    }

    tauri_build::build()
}
