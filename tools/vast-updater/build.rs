use std::{env, path::PathBuf};

fn main() {
    let directory = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("Cargo manifest directory"));
    if env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") {
        return;
    }
    // vast-updater: Common Controls 6 (marquee progress), DPI awareness and asInvoker.
    // vast-updater-bootstrapper: requireAdministrator, like the .NET bootstrapper it replaces.
    for name in ["vast-updater", "vast-updater-bootstrapper"] {
        let manifest = directory.join(format!("{name}.manifest"));
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg-bin={name}=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg-bin={name}=/MANIFESTINPUT:{}", manifest.display());
        println!("cargo:rustc-link-arg-bin={name}=/MANIFESTUAC:NO");
    }
}
