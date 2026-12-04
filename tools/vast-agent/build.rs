use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    let contract = "../../src/shared/agent-protocol.ts";
    println!("cargo:rerun-if-changed={contract}");
    let result = Command::new("node")
        .args([
            "-e",
            "const m = require(process.argv[1]); process.stdout.write(JSON.stringify({version:m.AGENT_PROTOCOL_VERSION,commands:m.AGENT_COMMANDS}))",
            contract,
        ])
        .output()
        .expect("Node is required to build Vast");
    assert!(
        result.status.success(),
        "Could not read the Vast Agent protocol: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo output directory"));
    fs::write(out.join("schema.json"), result.stdout).expect("Write generated schema");
}
