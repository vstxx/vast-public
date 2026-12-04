//! `VastUpdater-<version>.exe`, the downloadable single-file updater for one release.
//! Release values are compiled in by `scripts/build-updater-bootstrapper.ps1`.

#![deny(unsafe_code)]

use std::process::ExitCode;
use vast_updater::bootstrap::{self, Release};

const fn or_empty(value: Option<&'static str>) -> &'static str {
    match value {
        Some(value) => value,
        None => "",
    }
}

const RELEASE: Release = Release {
    version: or_empty(option_env!("VAST_BOOTSTRAPPER_VERSION")),
    manifest_url: or_empty(option_env!("VAST_BOOTSTRAPPER_MANIFEST_URL")),
    signature_policy: or_empty(option_env!("VAST_BOOTSTRAPPER_SIGNATURE_POLICY")),
    signer_subject: or_empty(option_env!("VAST_BOOTSTRAPPER_SIGNER_SUBJECT")),
};

fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    ExitCode::from(bootstrap::run(&RELEASE, &arguments).clamp(0, 255) as u8)
}
